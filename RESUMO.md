# APS: reconstrução de imagens com CGNR e CGNE

**Disciplina:** ICSM31, Desenvolvimento Integrado de Sistemas (UTFPR), prof. pbueno@utfpr.edu.br
**Situação:** etapas 1 a 4, algoritmos **CGNR e CGNE** nos dois servidores, otimização esparsa **CSR** e **cliente web em Nuxt** (com galeria e relatório comparativo) implementados. Falta apenas executar a rodada final ao vivo no navegador e consolidar a apresentação.

## 1. Visão geral

O sistema reconstrói imagens de ultrassom a partir de um sinal `g` e de uma matriz de modelo `H`, usando os algoritmos **CGNR** e **CGNE**. Ele segue a arquitetura cliente-servidor, com duas versões do servidor:

```
                    POST /reconstruir (sinal g em binário + metadados)
 ┌──────────────┐  ───────────────────────────────────────────────▶  ┌──────────────────────────┐
 │  Clientes    │                                                    │ Servidor Go   (:8081)    │
 │  (≥ 3)       │  ◀───────────────────────────────────────────────  │  compilado, tipado       │
 │  aplicam o   │     imagem f + metadados, ou 503 + Retry-After     ├──────────────────────────┤
 │  ganho       │                                                    │ Servidor Node (:8082)    │
 └──────────────┘                                                    │  interpretado, dinâmico  │
   CLI: loadtest/run.js                                              └──────────────────────────┘
   Web: client-nuxt/ (:3000)                                  fila FIFO + controle de admissão
                                                              H-1 e H-2 em CSR (~410–545 MB)
```

| Componente | Tecnologia | Status |
|---|---|---|
| Servidor compilado | Go 1.23 + gonum (BLAS) + goroutines (CGNR e CGNE) | ✅ pronto |
| Servidor interpretado | Node.js 22 + `Float64Array` + `worker_threads` / `SharedArrayBuffer` (CGNR e CGNE) | ✅ pronto |
| Cliente de carga (CLI) | Node.js ([`loadtest/run.js`](loadtest/run.js)) | ✅ pronto |
| Cliente com relatório de imagens | Nuxt 3 / Vue 3 ([`client-nuxt/`](client-nuxt/)) | ✅ pronto |
| Relatório comparativo final | Página `/comparativo` no Nuxt + exportação HTML/PDF | ✅ implementado (pendente apresentação final) |

## 2. Estrutura do projeto

```
data/                     dados do Moodle (não versionar: H-1.csv tem 679 MB)
  dados/                  Dados.zip descompactado (M, N, a, MN, aM)
  H-1.csv, H-2.csv        matrizes de modelo (+ .bin denso e .csr esparso)
  G-1, G-2, A-60x60-1     sinais do modelo 1 (60×60)
  g-30x30-1/2, A-30x30-1  sinais do modelo 2 (30×30)
docs/                     um documento por atividade semanal
server-go/
  linalg/                 CSV, cache .bin/.csr, produtos matriz-vetor em paralelo
  cgnr/                   CGNR, CGNE, ganho, fator c, gravação de PNG, testes
  metrics/                amostragem de CPU, memória e fila
  server/                 servidor HTTP, fila FIFO e controle de admissão
  cmd/blasbench           etapa 1: benchmark BLAS
  cmd/basicops            etapa 2: MN, aM, Ma
  cmd/cgnr                etapa 3: protótipo CGNR
  cmd/server              etapa 4+: servidor HTTP (CSR padrão, -dense opcional)
server-node/
  src/                    linalg, load, csr, pool (workers), cgnr/cgne, png, metrics, server
  bench/                  etapas 1–3 (blasbench, basicops, cgnr)
  server.js               etapa 4+: servidor HTTP (CSR padrão, --dense opcional)
client-nuxt/              aplicação web Nuxt 3 (simulação, galeria, sinal individual, comparativo)
loadtest/                 gerador de carga, planos de envio, script de saturação, gráficos
results/                  saídas: imagens PNG, métricas, resultados da saturação
README.md                 instruções gerais de instalação e execução
.gitignore                ignora data/, *.bin, *.csr, results/, node_modules/, builds
```

## 3. O que foi feito

### Etapa 1: seleção de linguagens e BLAS ([docs/etapa-1-linguagens-blas.md](docs/etapa-1-linguagens-blas.md))

- O CGNR depende quase só de produto matriz-vetor (GEMV): cerca de 22 por imagem.
- Medi o GEMV nas dimensões reais. Go (gonum + 4 goroutines) levou **~80 ms**, e Node (4 workers) **~250 ms**, na H do modelo 1 (50816×3600, 1,4 GB).
- O **ml-matrix** foi descartado: ficou ~7× mais lento em `Hᵀ·r`.
- O OpenBLAS via cgo foi descartado porque exige um compilador C, que não está instalado.

### Etapa 2: operações básicas ([docs/etapa-2-operacoes-basicas.md](docs/etapa-2-operacoes-basicas.md))

- `MN`, `aM` e `Ma` foram implementados nas duas linguagens, com checagem de dimensões e tratamento de escalar e de vetor linha/coluna.
- Contra o `Dados.zip`, **MN bate exatamente** e **aM bate dentro do arredondamento** do arquivo, que tem 2 casas decimais.
- `Ma` não tem resultado esperado no zip. Go e Node concordam até 1e-14.

### Etapa 3: protótipo CGNR ([docs/etapa-3-cgnr.md](docs/etapa-3-cgnr.md))

- CGNR, ganho de sinal, `λ` e `c = ‖HᵀH‖₂` (por iteração de potência) nas duas linguagens.
- **Cache binário de H:** a leitura da `H-1` caiu de 37 s (CSV) para ~4 s (.bin). Go e Node usam o mesmo formato, e o arquivo gerado é idêntico byte a byte.
- **Validação:**
  - Uma imagem sintética reconstruída teve correlação de **0,99** com o original.
  - Os sinais `G-*` e `g-30x30-*` geram *phantoms* de alvos pontuais coerentes, e o ganho realça os alvos profundos.
  - Go e Node dão **resultados idênticos**: mesmas iterações, mesmo ε e diferença de no máximo 1e-14.

### Etapa 4: saturação e controle ([docs/etapa-4-saturacao.md](docs/etapa-4-saturacao.md))

- **Servidores HTTP com a mesma API:**
  - `POST /reconstruir`: recebe o sinal e devolve a imagem.
  - `GET /status`: estado atual da fila e dos recursos.
  - `GET /relatorio`: dados do relatório comparativo.
  - `POST /reset`: zera as estatísticas.
  - CORS liberado para o Nuxt.
- **Controle de admissão:** recusa com `503` e `Retry-After` quando a fila passa de 20 imagens, quando a espera estimada passa de 30 s ou quando a memória passaria de 3000 MB.
  - A espera é estimada com uma média móvel (EWMA) do tempo de cada modelo.
  - Essa estimativa é calibrada na inicialização do servidor.
- **Gerador de carga:** planos com semente fixa, então os dois servidores recebem a **mesma sequência** de sinais.
  - Chegadas aleatórias (Poisson), sem esperar a resposta anterior.
  - Modelo, sinal e ganho sorteados.
  - Com `--retry`, o cliente reenvia respeitando o `Retry-After`.
- **Resultados no cenário saturado** (45 sinais em 6 s):
  - **Go:** reconstruiu as 45 imagens em 25 s.
  - **Node:** levou 114 s.
  - **Efeito do controle no Node:** a espera média caiu de 65 s para 21 s, e a fila média de 25,8 para 9,9. Todas as imagens foram entregues.
  - **Memória:** ficou estável em ~1,7 GB, dominada pelas matrizes H. A saturação aparece em tempo de espera e no tamanho da fila.

### Requisitos do enunciado

| Requisito | Status |
|---|---|
| Servidor em linguagem interpretada e em linguagem compilada | ✅ Node e Go |
| Executar o algoritmo de reconstrução (CGNR) | ✅ |
| Parar com ε < 1e-4 ou após 10 iterações | ✅ usa `\|ε\|` (ver seção 5) |
| Metadados de cada imagem: cliente, sinal, algoritmo, início, fim, iterações | ✅ na resposta do servidor |
| Relatório do servidor: nº de imagens, tempo total, gráficos de CPU e memória, fila média e moda, tempo médio | ✅ dados em `/relatorio`, gráficos SVG e página `/comparativo` no Nuxt (HTML/PDF) |
| Iniciar ≥ 3 clientes simultâneos | ✅ CLI e Nuxt |
| ≥ 15 sinais por cliente em intervalos aleatórios | ✅ CLI e Nuxt |
| Ganho e modelo aleatórios, com o ganho aplicado no cliente | ✅ CLI e Nuxt |
| Relatório do cliente com todas as imagens e suas informações | ✅ Galeria no Nuxt com canvas, metadados e exportação HTML/PDF |
| Mesma sequência de sinais para os dois servidores | ✅ planos em `loadtest/planos/` (carregáveis no CLI e no Nuxt) |
| Algoritmo CGNE | ✅ implementado em Go, Node, CLI e Nuxt (`algoritmo=CGNE`) |

## 4. Como executar

Pré-requisitos: Go 1.23+, Node.js 22+ e os dados do Moodle em `data/`. Os servidores carregam `H-1` e `H-2` em formato esparso **CSR** (`H-1.csr`, `H-2.csr`) em **< 0,6 s** usando ~410 MB (Go) e ~545 MB (Node). Para usar o modo denso original, passe `-dense` (Go) ou `--dense` (Node).

```bash
cd server-go && go build -o bin/server.exe ./cmd/server && ./bin/server.exe -addr :8081
```

```bash
cd server-node && node server.js --port 8082
```

```bash
cd client-nuxt && npm install && npm run dev   # http://localhost:3000
```

```bash
cd loadtest && node run.js --plan planos/moderado.json --url http://localhost:8081 --out ../results/teste --algorithm CGNR --retry
```

Bateria completa de saturação, que inicia e para os servidores sozinha:

```bash
cd loadtest && bash saturacao.sh ambos && node graficos.js
```

Comandos das etapas 1–3: ver a seção "Como executar" de cada documento em `docs/`.

> ⚠️ Faça as medições comparativas **com o carregador ligado** (e de preferência rodando um servidor de cada vez para não disputar CPU durante o benchmark). Na versão densa original cada servidor ocupava ~1,7 GB; com CSR o uso caiu para ~410 MB (Go) e ~545 MB (Node).

## 5. Interpretações a confirmar com o professor

1. **Critério de parada:** foi usado `|‖rᵢ₊₁‖ − ‖rᵢ‖| < 1e-4`. Sem o módulo, ε é negativo e o algoritmo pararia na 1ª iteração. O "1e10-4" do enunciado foi lido como `1e-4`.
2. **Ordem do sinal:** `g` tratado como a matriz S×N em ordem de coluna, ou seja, `g[(c−1)·S + (l−1)]`. As imagens são coerentes com essa ordem.
3. **"Ganho definido aleatoriamente":** foi implementado como sortear se o ganho é aplicado ou não. A outra leitura possível é sortear um fator de ganho.
4. **`c` e `λ`:** são calculados e registrados, mas o CGNR do enunciado não os usa.
5. **Arquivos `A-60x60-1` e `A-30x30-1`:** são o 3º sinal de cada modelo, e não imagens de referência. Eles não convergem em 10 iterações, porque o ε final fica entre 10 e 4e5, já que a amplitude do sinal é muito maior.
6. **Imagens de referência do Moodle ("Imagem 1", "Imagem 2"):** não foram baixadas. Falta a comparação visual com elas.

## 6. Próximos passos

### Prioridade alta (vale nota)

1. **✅ Cliente em Nuxt** (40% da nota, "R") — implementado em `client-nuxt/`:
   - Tela para configurar e disparar ≥ 3 clientes × ≥ 15 sinais contra o servidor Go ou Node, com planos por semente, ganho no cliente, envio binário e reenvio com `Retry-After`.
   - Sinais servidos de `data/` via Nitro (`/api/signals`) ou carregados via upload CSV no navegador.
   - Galeria com **todas as imagens reconstruídas** (canvas a partir de `f` em ordem de coluna) com cliente, sinal, algoritmo, início, fim e iterações, mais exportação em **HTML** e **PDF**.
2. **Relatório comparativo final** (20% da nota, "I") — página `/comparativo` pronta (HTML/PDF); falta apenas executar a bateria/rodada final ao vivo (agora com CSR e CGNE) no carregador e salvar a apresentação/PDF final.
3. **✅ CGNE implementado** nos dois servidores (`algoritmo=CGNE`), no CLI (`--algorithm CGNE`) e no Nuxt (incluindo comparação CGNR × CGNE).

### Prioridade média (desempenho e robustez)

4. **✅ H esparsa (CSR) implementada em Go e Node:** `H-1` tem apenas 15,1% de não-zeros e `H-2` 25,4%. Com cache compartilhado `.csr` + SpMV paralelo balanceado por `nnz`, a RAM caiu de ~1,7 GB para **410 MB (Go)** e **545 MB (Node)**, a carga caiu para **< 0,6 s** e a calibração de 10 iterações no modelo 1 caiu para **599 ms (Go)** e **1.210 ms (Node)** (diferença `< 1e-12` contra a versão densa). Flag `-dense` / `--dense` mantida para comparação.
5. **`Retry-After` = espera estimada total:** opcional para reduzir quantidade de 503s em rajadas extremas.
6. **✅ Respeitar a fila máxima com exatidão:** reserva atômica de vaga na admissão implementada em Go e Node.
7. **H em float32:** opcional (com CSR, o consumo de RAM já caiu para ~410–545 MB).

### Organização

8. **✅ `.gitignore` criado na raiz** ignorando `data/`, `*.bin`, `*.csr`, `results/`, `node_modules/`, `server-go/bin/` e saídas do Nuxt (inicializar `git init` se for publicar em repositório).
9. **✅ `README.md` criado na raiz** com instruções de instalação e execução.
10. **Confirmar as interpretações da seção 5** com o professor.
