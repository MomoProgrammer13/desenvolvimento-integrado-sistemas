# Etapa 3: protótipo do algoritmo CGNR

**Objetivo:** implementar o CGNR, validar os resultados com os dados experimentais e medir o tempo total de execução, o uso de memória e a ocupação de CPU.

## 1. Implementação

| | Go (compilado) | Node.js (interpretado) |
|---|---|---|
| CGNR, ganho e fator `c` | [`server-go/cgnr/cgnr.go`](../server-go/cgnr/cgnr.go) | [`server-node/src/cgnr.js`](../server-node/src/cgnr.js) |
| `H·p` e `Hᵀ·r` em paralelo | [`server-go/linalg/parallel.go`](../server-go/linalg/parallel.go): goroutines e Dgemv do gonum por bloco de linhas | [`server-node/src/pool.js`](../server-node/src/pool.js): `worker_threads` e `SharedArrayBuffer` (linhas para `H·p`, colunas para `Hᵀ·r`) |
| Carga de `H` com cache binário | [`server-go/linalg/load.go`](../server-go/linalg/load.go) | [`server-node/src/load.js`](../server-node/src/load.js) |
| Imagem PNG | [`server-go/cgnr/image.go`](../server-go/cgnr/image.go) (`image/png`) | [`server-node/src/png.js`](../server-node/src/png.js) (encoder próprio com `zlib`) |
| Medição de CPU e memória | [`server-go/metrics/metrics.go`](../server-go/metrics/metrics.go) (gopsutil) | [`server-node/src/metrics.js`](../server-node/src/metrics.js) (`process.cpuUsage`, `memoryUsage.rss`) |
| Programa do protótipo | [`server-go/cmd/cgnr/main.go`](../server-go/cmd/cgnr/main.go) | [`server-node/bench/cgnr.js`](../server-node/bench/cgnr.js) |

### Algoritmo (Saad 2003, p. 266)

```
f0 = 0;  r0 = g;  z0 = Hᵀ·r0;  p0 = z0
para i = 0, 1, …
    wi   = H·pi
    αi   = ‖zi‖² / ‖wi‖²
    fi+1 = fi + αi·pi
    ri+1 = ri − αi·wi
    ε    = | ‖ri+1‖₂ − ‖ri‖₂ |      → para se ε < 1e-4 ou i+1 = 10
    zi+1 = Hᵀ·ri+1
    βi   = ‖zi+1‖² / ‖zi‖²
    pi+1 = zi+1 + βi·pi
```

Cada iteração faz **dois** produtos matriz-vetor (`H·p` e `Hᵀ·r`), e nada mais pesa no custo. Os demais passos são operações de vetor.

Decisões de interpretação do enunciado:

- **Critério de parada:** foi usado o valor absoluto `|ε|`. Como o resíduo diminui, `‖ri+1‖ − ‖ri‖` é negativo, e sem o módulo o algoritmo pararia logo na primeira iteração. O "1e10-4" do enunciado foi lido como `1e-4`.
- **Ganho de sinal:** `γl = 100 + (1/20)·l·√l` aplicado a cada amostra `l = 1..S` de cada sensor `c = 1..N`. O vetor `g` foi tratado como a matriz S×N em ordem de coluna, ou seja, `g[(c−1)·S + (l−1)]`. As imagens confirmam essa ordem: com o ganho, os alvos profundos ficam realçados, como mostra a seção 2. No sistema final, o ganho é aplicado no cliente. No protótipo ele é ativado pela opção `-gain`.
- **Imagem:** o vetor `f` (60·60 ou 30·30) é remontado em ordem de coluna e normalizado de [min, max] para [0, 255].
- **`λ = max|Hᵀg| · 0,10`:** sai de graça, porque `z0 = Hᵀg`. É registrado em cada resultado, mas o CGNR do enunciado não o usa.
- **`c = ‖HᵀH‖₂`:** estimado por iteração de potência (30 passos, sem montar `HᵀH`). Valores: **modelo 1 ≈ 8,4071e-08**, **modelo 2 ≈ 8,2545e-08**. Também não é usado pelo CGNR.

### Cache binário de `H`

Ler o CSV da `H-1` (679 MB de texto) leva **37 s** em Go. Na primeira leitura, cada servidor grava um `H-<n>.bin` (cabeçalho com linhas e colunas + float64 little-endian). Daí em diante, a carga leva **~4 s** para a `H-1` e **~0,2 s** para a `H-2`. Os dois servidores usam o mesmo formato, e o `.bin` gerado pelo Node é idêntico, byte a byte, ao gerado pelo Go.

## 2. Validação

### 2.1 Imagem sintética (resultado conhecido)

Foi criada uma imagem `f` com um retângulo (valor 1) e um disco (valor 0,6). O sinal foi calculado como `g = H·f`, e o CGNR reconstruiu a imagem a partir dele.

| Modelo | Iterações | Erro relativo ‖f̂ − f‖/‖f‖ | Correlação |
|---|---:|---:|---:|
| 1 (60×60) | 5 | 0,120 | **0,9915** |
| 2 (30×30) | 4 | 0,116 | **0,9920** |

| Original | Reconstruída (modelo 1) |
|---|---|
| ![](../results/go/modelo1/sintetica-original.png) | ![](../results/go/modelo1/sintetica.png) |

A reconstrução recupera a forma e a posição dos objetos, o que confirma o algoritmo e a orientação da imagem.

### 2.2 Sinais do Moodle

| Sinal | Sem ganho | Com ganho |
|---|---|---|
| `G-1` (modelo 1) | ![](../results/go/modelo1/G-1.png) | ![](../results/go-ganho/modelo1/G-1.png) |
| `G-2` (modelo 1) | ![](../results/go/modelo1/G-2.png) | ![](../results/go-ganho/modelo1/G-2.png) |
| `A-60x60-1` (modelo 1) | ![](../results/go/modelo1/A-60x60-1.png) | ![](../results/go-ganho/modelo1/A-60x60-1.png) |
| `g-30x30-1` (modelo 2) | ![](../results/go/modelo2/g-30x30-1.png) | ![](../results/go-ganho/modelo2/g-30x30-1.png) |
| `g-30x30-2` (modelo 2) | ![](../results/go/modelo2/g-30x30-2.png) | ![](../results/go-ganho/modelo2/g-30x30-2.png) |
| `A-30x30-1` (modelo 2) | ![](../results/go/modelo2/A-30x30-1.png) | ![](../results/go-ganho/modelo2/A-30x30-1.png) |

- **`G-*` e `g-30x30-*`** são *phantoms* de alvos pontuais. Sem ganho, os alvos profundos (parte de baixo da imagem) aparecem fracos. Com ganho, ficam com intensidade parecida com a dos rasos, que é o efeito esperado da compensação de atenuação.
- **`A-*`** têm amplitude muito maior (até ~3e5) e **não convergem** em 10 iterações (ε final de 10 a 4e5). Como o limite de `1e-4` é absoluto, ele depende da escala do sinal. O resultado é uma imagem com ruído e poucas estruturas visíveis.
- As imagens de referência do Moodle ("Imagem 1", "Imagem 2") não estão em `data/`. Para fechar a validação, elas devem ser comparadas visualmente com estas.

### 2.3 Go × Node

As duas versões chegam ao **mesmo número de iterações e ao mesmo ε** em todos os 14 casos (6 sinais × com/sem ganho, mais as 2 sintéticas). A diferença relativa máxima entre os vetores `f` ficou entre **3,5e-16 e 1,1e-14**, ou seja, só arredondamento de ponto flutuante.

## 3. Tempo, memória e CPU

Os números abaixo vêm de execuções com ganho, depois que o `.bin` já existia. **O notebook (i5-7200U, 4 threads, 7,9 GB) estava na bateria**, com a CPU limitada pelo modo de economia de energia. Os tempos variaram até 2× entre execuções iguais. As medições do relatório comparativo final devem ser feitas com o carregador ligado.

| | Go, modelo 1 | Node, modelo 1 | Go, modelo 2 | Node, modelo 2 |
|---|---:|---:|---:|---:|
| Carga de `H` (.bin) | 3,8 s | 5,1 s | 0,18 s | 0,17 s |
| Tempo por imagem (10 iterações) | 1,9–3,6 s | 5,7–6,5 s | 0,20–0,26 s | 1,07–1,33 s |
| Tempo total (carga + 3 imagens) | 11,7 s | 24,7 s | 0,94 s | 4,4 s |
| CPU média (% da máquina) | 34 % | 65 % | 50 % | 48 % |
| Pico de memória (RSS) | 1429 MB | 1549 MB | 214 MB | 335 MB |

- O pico de memória é quase todo da matriz `H` (1396 MB no modelo 1 e 192 MB no modelo 2). Cada reconstrução usa só alguns vetores (menos de 1 MB).
- Na primeira execução do Go (com a leitura do CSV), o pico chegou a **2044 MB**, por causa das strings temporárias do parser.
- O Go foi **2–5× mais rápido** por imagem. O Node usa mais CPU para fazer o mesmo trabalho, porque o laço em JS gera menos operações por ciclo que o Dgemv em assembly do gonum.
- As amostras (a cada 100 ms) ficam em `results/<servidor>/modelo<n>/metricas.csv`, com as colunas `tempo_s, cpu_pct, rss_mb`. Elas vão alimentar os gráficos de CPU e memória do relatório comparativo.

## 4. Como executar

```bash
cd server-go
go build -o bin/cgnr.exe ./cmd/cgnr
./bin/cgnr.exe -model 1 -gain            # sinais do modelo 1, com ganho
./bin/cgnr.exe -model 2 -synthetic -norm # validação sintética e fator c
```

```bash
cd server-node
node bench/cgnr.js --model 1 --gain
node bench/cgnr.js --model 2 --synthetic --norm
```

Opções comuns: `-signals a.csv,b.csv`, `-maxiter 10`, `-tol 1e-4`, `-scale 4` (ampliação do PNG) e `-out` (pasta de saída). Cada execução grava, em `results/…/modelo<n>/`, os PNGs, o vetor `f` de cada imagem (`*-f.csv`), o `resultados.json` com os metadados exigidos (cliente, sinal, algoritmo, início, fim, iterações, além de ε, resíduo e λ) e o `metricas.csv`.

## 5. Próximos passos

- **Desempenho:** a `H` tem só **25% de elementos não nulos** (medido na `H-2`). Guardar a matriz em formato esparso (CSR) reduziria a memória e o custo de cada produto em ~4×. Isso fica como otimização candidata para a etapa 4.
- **Etapa 4:** transformar os protótipos em servidores HTTP com fila de reconstrução, testar a saturação e criar o controle de admissão.
