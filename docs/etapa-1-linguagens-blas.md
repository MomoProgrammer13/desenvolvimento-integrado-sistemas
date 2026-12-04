# Etapa 1: seleção de linguagens e bibliotecas BLAS

**Disciplina:** ICSM31, Desenvolvimento Integrado de Sistemas (UTFPR)
**Projeto:** APS semestral, reconstrução de imagens com CGNR/CGNE em arquitetura cliente-servidor

## 1. Escolhas

| Componente | Linguagem | Tipagem / execução | Biblioteca de álgebra linear |
|---|---|---|---|
| Servidor A | **Go 1.23** | compilada, fortemente e estaticamente tipada | **gonum v0.15.1** (`gonum/mat`, `gonum/blas/blas64`) |
| Servidor B | **JavaScript (Node.js 22)** | interpretada (JIT V8), tipagem dinâmica e fraca | **Float64Array + `worker_threads`** com `SharedArrayBuffer` (ml-matrix avaliada e descartada para o laço principal) |
| Cliente e relatórios | **Nuxt (Vue 3, Node.js 22)** | interpretada | não faz álgebra pesada: só aplica o ganho de sinal e mostra as imagens |

Os dois servidores expõem a mesma API HTTP, então o mesmo cliente Nuxt envia a mesma sequência de sinais para os dois, como o enunciado exige.

## 2. O que o algoritmo precisa da biblioteca

No CGNR, cada iteração faz:

| Operação | Tipo BLAS | Custo (modelo 1) |
|---|---|---|
| `w = H·p` | Nível 2 (GEMV) | 50816 × 3600 ≈ 183 M multiplicações |
| `z = Hᵀ·r` | Nível 2 (GEMV transposta) | ≈ 183 M multiplicações |
| `f += α·p`, `r -= α·w`, `p = z + β·p` | Nível 1 (AXPY) | desprezível |
| `‖z‖²`, `‖w‖²`, `‖r‖` | Nível 1 (DOT / NRM2) | desprezível |

Com no máximo 10 iterações, uma reconstrução custa cerca de **22 produtos matriz-vetor**. O desempenho do servidor depende quase só do GEMV em `H` e `Hᵀ`.

Outras operações exigidas:

- **Operações básicas da etapa 2** (`MN = M·N`, `aM = a·M`, `Ma = M·a`): GEMM e escala de matriz. O gonum tem `mat.Dense.Mul` e `Scale`; em JS basta um laço triplo, porque as matrizes de teste são pequenas.
- **Fator de redução** `c = ‖HᵀH‖₂`: `HᵀH` tem 3600 × 3600 no modelo 1. Em Go dá para calcular com `Mul` (GEMM paralelo do gonum). Nas duas linguagens também dá para estimar a norma espectral por **iteração de potência** usando só GEMV, sem montar `HᵀH`. Esse valor é calculado **uma vez por modelo**, na inicialização, e não por imagem.
- **Regularização** `λ = max|Hᵀg| · 0,10`: um GEMV transposto por sinal.

## 3. Restrições de memória

A máquina de desenvolvimento tem um Intel i5-7200U (2 núcleos / 4 threads) e **7,9 GB de RAM**.

| Modelo | Dimensão de H | float64 | float32 |
|---|---|---|---|
| 1 (60×60) | 50816 × 3600 | **1,40 GB** | 0,70 GB |
| 2 (30×30) | 27904 × 900 | 0,19 GB | 0,10 GB |

- Cada servidor mantém as duas matrizes `H` carregadas o tempo todo (≈ 1,6 GB). Elas são lidas do CSV **uma vez**, na inicialização, e todas as requisições compartilham essa cópia. Nenhuma reconstrução copia `H`.
- Rodar os dois servidores ao mesmo tempo usaria ≈ 3,2 GB. Cabe, mas o comparativo deve executar **um servidor por vez** para que um não roube CPU e memória do outro.
- No Node, `H` fica num `SharedArrayBuffer` fora do heap do V8, então o limite padrão do heap (≈ 2–4 GB) não se aplica. O tamanho máximo de buffer no Node 22 é 2⁵³−1 bytes, o que já foi verificado.
- Se faltar memória, dá para usar float32 e reduzir pela metade. Isso fica como opção para a etapa 4 (controle de saturação).

## 4. Verificação experimental

Os benchmarks usam matrizes aleatórias nas **dimensões reais** dos modelos e medem o tempo de `H·p` e `Hᵀ·r`. Todas as variantes foram comparadas entre si, e a diferença máxima ficou em ~1e-10, que é só erro de arredondamento.

- Go: [`server-go/cmd/blasbench/main.go`](../server-go/cmd/blasbench/main.go), execute `go run ./cmd/blasbench -model 1`
- Node: [`server-node/bench/blasbench.js`](../server-node/bench/blasbench.js), execute `node bench/blasbench.js 1`

### Resultados (ms por operação, média de 5–10 execuções)

| Implementação | Mod. 2 `H·p` | Mod. 2 `Hᵀ·r` | Mod. 1 `H·p` | Mod. 1 `Hᵀ·r` |
|---|---:|---:|---:|---:|
| Go: gonum (1 thread) | 17,3 | 18,4 | 148,1 | 142,5 |
| **Go: gonum + goroutines (4)** | **9,9** | **11,3** | **80,4** | **80,0** |
| JS: Float64Array (1 thread) | 116,3 | 126,0 | 628,2 | 422,2 |
| JS: ml-matrix | 88,1 | 858,6 | não executado | não executado |
| **JS: Float64Array + 4 workers** | **29,1** | **31,8** | **242,8** | **254,1** |

### Estimativa por imagem (≈ 22 GEMV)

| Servidor | Modelo 2 | Modelo 1 |
|---|---:|---:|
| Go paralelo | ≈ 0,2 s | ≈ 1,8 s |
| Node com workers | ≈ 0,7 s | ≈ 5,5 s |

O cenário mínimo do enunciado é 3 clientes × 15 sinais = 45 imagens. Com metade em cada modelo, a carga dá ≈ 45 s em Go e ≈ 140 s em Node, sem contar a fila. As duas linguagens atendem o requisito funcional, e a diferença de desempenho é justamente o que o relatório comparativo deve mostrar.

## 5. Justificativa

### Go + gonum

- Compilada para código nativo, fortemente tipada, com GC. Atende o requisito do servidor compilado.
- O gonum é a biblioteca de álgebra linear padrão do ecossistema Go. Ela traz uma implementação BLAS completa (níveis 1, 2 e 3) em Go puro, com kernels em assembly para amd64.
- Goroutines deixam paralelizar o GEMV por blocos de linhas de forma simples. Com 4 threads o ganho foi de ~1,8× na medição.
- O `net/http` da biblioteca padrão resolve o servidor HTTP sem framework.
- **Alternativa considerada:** gonum ligado ao OpenBLAS via cgo (`gonum/netlib`). Ela exige um compilador C (MinGW), que não está instalado. Fica como otimização opcional e não é necessária para atender os requisitos.

### Node.js + Float64Array + worker_threads

- JavaScript é interpretado (com JIT) e de tipagem dinâmica e fraca. Atende o requisito do servidor interpretado.
- Não existe binding BLAS nativo bem mantido para Node no Windows sem ferramentas de compilação C++.
- Laços simples sobre `Float64Array` (memória contígua) são otimizados pelo JIT do V8 e foram mais rápidos que o **ml-matrix** em `Hᵀ·r` (126 ms contra 859 ms). O ml-matrix guarda a matriz como array de linhas e, no `mmul`, copia dados para a transposta. Ele continua útil para as operações pequenas da etapa 2.
- `worker_threads` + `SharedArrayBuffer` dão paralelismo real sem copiar `H` para cada thread. O ganho foi de ~4× no modelo 2 e ~2× no modelo 1, onde o limite passa a ser a banda de memória.
- Usar a mesma linguagem do front-end (Nuxt) reduz a troca de contexto da equipe.

### Nuxt (cliente)

- Simula os ≥ 3 clientes simultâneos, cada um com 15+ sinais em intervalos aleatórios. Sorteia o modelo e aplica o ganho `γₗ = 100 + (1/20)·l·√l` antes de enviar.
- Gera a **mesma sequência** de sinais para os dois servidores, a partir de uma semente fixa e de uma lista de envios salva.
- Mostra as imagens reconstruídas com os metadados exigidos (cliente, sinal, algoritmo, início, fim, iterações) e os relatórios comparativos, com gráficos de CPU e memória.

## 6. Requisitos não funcionais × escolhas

| Requisito | Como é atendido |
|---|---|
| Uma versão interpretada e outra compilada | Node.js (JS) e Go |
| Parar quando ε < 1e-4 ou após 10 iterações | Fica no laço do CGNR, igual nas duas versões |
| Reconstruir o maior número de imagens no menor tempo | `H` carregada uma vez, GEMV paralelo e fila de reconstrução com nº de workers configurável |
| Medir tempo, CPU e memória | Go: `runtime.MemStats` e amostragem de CPU do processo. Node: `process.memoryUsage()` e `process.cpuUsage()`. Um coletor externo (ex.: `gopsutil` / `pidusage`) amostra os dois do mesmo jeito para os gráficos |
| Fila: média e moda | Contador da fila amostrado periodicamente pelo próprio servidor |
| Evitar saturação (etapa 4) | Limite de reconstruções simultâneas, fila com tamanho máximo e resposta 503/Retry-After, decidido pela memória livre medida |

## 7. Riscos e próximos passos

1. **Leitura dos CSVs:** a `H` do modelo 1 em texto deve ter mais de 1 GB. É preciso ler com streaming e, depois da primeira leitura, salvar um cache binário (`.bin` float64) para acelerar as inicializações seguintes.
2. **Etapa 2:** implementar `MN`, `aM` e `Ma` nas duas linguagens e validar com o `Dados.zip`, que deve ficar na pasta `data/`.
3. **Etapa 3:** implementar o CGNR (e o CGNE), validar com os sinais do Moodle e medir tempo, memória e CPU.
4. **Etapa 4:** testes de saturação e o algoritmo de controle.
