# Reconstrução de Imagens de Ultrassom — CGNR & CGNE

Projeto semestral (APS) da disciplina **ICSM31 — Desenvolvimento Integrado de Sistemas (UTFPR)**.

Sistema cliente-servidor para reconstrução de imagens de ultrassom (60×60 e 30×30 pixels) pelos algoritmos **CGNR** (*Conjugate Gradient Normal Residual*) e **CGNE** (*Conjugate Gradient Method Normal Error*), comparando duas implementações de servidor com a mesma API HTTP:

- **Servidor Go (`server-go/`, porta `:8081`)**: linguagem compilada e fortemente tipada (`gonum` BLAS + goroutines).
- **Servidor Node.js (`server-node/`, porta `:8082`)**: linguagem interpretada e dinamicamente tipada (`Float64Array` + `worker_threads` / `SharedArrayBuffer`).
- **Cliente Web Nuxt (`client-nuxt/`, porta `:3000`)**: simulação simultânea de ≥ 3 clientes × ≥ 15 sinais, ganho aplicado no cliente, galeria completa das imagens reconstruídas, exportação de relatório (HTML e PDF) e painel comparativo Go × Node.js.
- **Cliente de carga CLI (`loadtest/`)**: reprodução determinística de planos com semente fixa e geração de gráficos SVG.

---

## Pré-requisitos

- **Go 1.23+**
- **Node.js 22+** (e `npm`)
- Dados do Moodle colocados na pasta `data/` na raiz do projeto:
  - Matrizes: `H-1.csv` (50816×3600) e `H-2.csv` (27904×900)
  - Sinais Modelo 1 (60×60): `G-1.csv`, `G-2.csv`, `A-60x60-1.csv`
  - Sinais Modelo 2 (30×30): `g-30x30-1.csv`, `g-30x30-2.csv`, `A-30x30-1.csv`

> **Cache esparso CSR e memória:** por padrão, os dois servidores carregam `H-1` (15,1% não-zeros) e `H-2` (25,4% não-zeros) em formato esparso **CSR** usando o cache binário compartilhado `H-1.csr` / `H-2.csr`. Com isso, o carregamento cai para **< 0,6 s** e o consumo de RAM cai de ~1,7 GB para **~410 MB (Go)** e **~545 MB (Node)**. Para comparar com a versão densa original, use `-dense` (Go) ou `--dense` (Node). Faça as medições finais com o notebook ligado ao carregador.

---

## Como executar

### 1. Compilar e iniciar um dos servidores

**Servidor Go (compilado — `:8081`):**
```bash
cd server-go
go build -o bin/server.exe ./cmd/server
./bin/server.exe -addr :8081
```

**Servidor Node.js (interpretado — `:8082`):**
```bash
cd server-node
node server.js --port 8082
```

Opções de controle de admissão (padrão: ativo, `FILA_MAX=20`, `ESPERA_MAX=30s`, `MEM_MAX=3000 MB`):
- Go: `-control=false -max-queue 20 -max-wait 30s -max-mem 3000`
- Node: `--no-control --max-queue 20 --max-wait 30 --max-mem 3000`

### 2. Iniciar o cliente web (Nuxt 3)

```bash
cd client-nuxt
npm install
npm run dev
```

Acesse **`http://localhost:3000`**:
- **Simulação & Galeria (`/`)**: selecione o servidor (Go `:8081` ou Node `:8082`), carregue um plano salvo (`moderado.json`, `saturado.json`) ou gere um novo com semente fixa (≥ 3 clientes × ≥ 15 sinais), escolha `CGNR` ou `CGNE`, execute a simulação e exporte o relatório completo do cliente em **HTML** ou **PDF**.
- **Sinal Individual (`/individual`)**: envie um sinal específico (de `data/` ou upload de CSV) e compare **Sem Ganho × Com Ganho** ou **CGNR × CGNE** lado a lado.
- **Relatório Comparativo (`/comparativo`)**: compare **Go × Node.js** usando as execuções salvas da bateria de saturação (`results/saturacao/`) ou as execuções capturadas ao vivo pelo Nuxt, com gráficos interativos de CPU, memória RSS e fila.

### 3. Executar testes de carga por CLI (opcional)

```bash
cd loadtest
node run.js --plan planos/moderado.json --url http://localhost:8081 --out ../results/teste-go --algorithm CGNR --retry
```

Bateria completa de saturação (inicia e para os servidores automaticamente e gera os gráficos SVG):
```bash
cd loadtest
bash saturacao.sh ambos && node graficos.js
```

---

## API HTTP dos servidores (idêntica em Go e Node.js)

| Rota | Descrição |
|---|---|
| `POST /reconstruir?cliente=&sinal=&modelo=1\|2&algoritmo=CGNR\|CGNE` | Corpo em binário (`float64` little-endian) contendo o sinal `g` já com ganho aplicado pelo cliente. Retorna JSON com a imagem `f` e todos os metadados (`cliente`, `sinal`, `algoritmo`, `inicio`, `fim`, `iteracoes`, `epsilon`, `duracao_ms`, `espera_ms`, `lado`), ou `503` com `Retry-After`. |
| `GET /status` | Estado em tempo real da fila, execução, concluídas, recusadas, CPU%, RAM RSS e estimativas EWMA por modelo. |
| `GET /relatorio` | Relatório comparativo acumulado desde o último `/reset`: nº de imagens, tempo total, médias de reconstrução e espera, média e moda da fila, CPU média, pico de RAM e amostras a cada 100 ms. |
| `POST /reset` | Zera estatísticas e amostras sem recarregar as matrizes `H`. |

---

## Estrutura do repositório

- `server-go/` — servidor HTTP, operações lineares BLAS (`gonum`), CGNR/CGNE e métricas em Go
- `server-node/` — servidor HTTP, pool de `worker_threads` com `SharedArrayBuffer`, CGNR/CGNE e métricas em Node.js
- `client-nuxt/` — interface web Nuxt 3 (simulação multi-cliente, galeria, relatório HTML/PDF e painel comparativo)
- `loadtest/` — gerador de carga determinístico (`run.js`), planos salvos (`planos/`), bateria `saturacao.sh` e `graficos.js`
- `observability/` — dashboard comparativo Grafana (`grafana-dashboard-cgnr.json`) e stack local opcional (Collector + Grafana LGTM)
- `docs/` — relatórios das etapas semanais 1 a 4
- `RESUMO.md` — resumo geral do projeto e decisões técnicas

---

## Observabilidade com OpenTelemetry (Grafana Cloud)

Todos os serviços (`server-go`, `server-node`, `client-nuxt` Nitro + Browser e `loadtest`) estão instrumentados com **OpenTelemetry** (OTLP/HTTP + propagação W3C `TraceContext` via `traceparent`) e enviam traces e métricas diretamente para o **Grafana Cloud** via HTTPS, sem necessidade de subir Collector/Grafana local.

### 1. Configurar credenciais do Grafana Cloud

1. No portal do Grafana Cloud, abra **Connections → Add new connection → OpenTelemetry** (ou **Configure → Details**) para obter a URL do gateway OTLP e o token de autenticação (`Authorization=Basic%20...`).
2. Copie `.env.example` para `.env` na raiz do repositório e preencha os valores:
   ```bash
   cp .env.example .env
   ```
   ```env
   OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp-gateway-<region>.grafana.net/otlp
   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20<base64(instance_id:api_token)>
   OTEL_METRIC_EXPORT_INTERVAL=15000
   ```
   *(Alternativamente, se `OTEL_EXPORTER_OTLP_HEADERS` não for informado, os serviços aceitam `GRAFANA_CLOUD_INSTANCE_ID` + `GRAFANA_CLOUD_API_TOKEN` ou `OTEL_EXPORTER_OTLP_TOKEN`.)*
3. No **client-nuxt**, o navegador envia spans para o proxy interno `/api/otel/traces`, que encaminha ao Grafana Cloud com o cabeçalho `Authorization` lido no servidor — o token nunca é exposto ao navegador.
4. Importe o arquivo [`observability/grafana-dashboard-cgnr.json`](observability/grafana-dashboard-cgnr.json) no Grafana Cloud (**Dashboards → New → Import**) selecionando sua fonte de dados Prometheus/Mimir.

- **Sem `.env` / `OTEL_EXPORTER_OTLP_ENDPOINT` (ou com `OTEL_SDK_DISABLED=true`):** os exportadores OTLP ficam desativados silenciosamente (sem tentativas em `localhost:4318`), mantendo a propagação W3C `traceparent` ativa e sem impactar a execução.

### Stack local Docker (opcional / legado)

Caso queira testar localmente em vez do Grafana Cloud, aponte `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` e `PYROSCOPE_SERVER_ADDRESS=http://localhost:4040` no `.env` e suba o Collector + Grafana LGTM:
```bash
cd observability
docker compose up -d
```
- **Grafana local:** `http://localhost:3001` | **OTLP HTTP / gRPC:** `localhost:4318` / `localhost:4317` | **Pyroscope:** `http://localhost:4040`

### Continuous Profiling (Grafana Pyroscope / Grafana Cloud Profiles)

Os serviços suportam profiling contínuo com envio direto via HTTP push para **Grafana Cloud Profiles** ou **Pyroscope local** (sem necessidade de eBPF/Linux):

- **`server-go` (`cgnr-server-go`)**: utiliza os SDKs oficiais `pyroscope-go` + `otel-profiling-go` (**Span Profiles**), exportando perfis de **CPU, alocações, heap in-use, goroutines, mutex e block** com labels dinâmicas (`algoritmo`, `modelo`) propagadas às goroutines de multiplicação matriz-vetor e correlacionadas aos spans do Tempo.
- **`server-node` (`cgnr-server-node`)**: utiliza o SDK oficial `@pyroscope/nodejs` (`Pyroscope.init()` + `format=pprof` binário gzipado, `spyName=nodespy`), coletando **Wall/CPU** (thread principal e `worker_threads` nomeados `csrMulVec`/`csrMulVecT` do `GemvPool`) e **Heap** (`inuse_space`/`inuse_objects`). Em Linux/macOS usa `Pyroscope.start()` completo com `collectCpuTime: true`; no Windows, usa o profiler de heap oficial e o profiler de tempo do próprio `@datadog/pprof` (compatível sem contexts).
- **`client-nuxt` (`cgnr-client-nuxt`)**: utiliza `@pyroscope/nodejs` no servidor Nitro com envio em formato binário `pprof`.

Para ativar no `.env` (veja `.env.example`):
```env
# Grafana Cloud: obtenha URL e User numérico em My Account -> Stack -> Pyroscope -> Details
PYROSCOPE_SERVER_ADDRESS=https://profiles-prod-<region>.grafana.net
PYROSCOPE_BASIC_AUTH_USER=<pyroscope-numeric-user-id>
PYROSCOPE_BASIC_AUTH_PASSWORD=<glc_...>
# PYROSCOPE_UPLOAD_RATE_MS=15000
```
- **Sem `PYROSCOPE_SERVER_ADDRESS` (ou com `PYROSCOPE_DISABLED=true`):** o profiling fica completamente desativado, sem overhead e sem tentativas de conexão.
- No Grafana, visualize em **Drilldown → Profiles** (ou **Explore → Pyroscope**), filtrando por `service_name` (`cgnr-server-go`, `cgnr-server-node`, `cgnr-client-nuxt`), `algoritmo`, `modelo` ou `thread`.
