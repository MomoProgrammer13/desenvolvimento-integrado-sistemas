# Etapa 4: testes de saturação e controle

**Objetivo:** fazer testes de saturação do sistema, medir os recursos e projetar um algoritmo que controle e evite a saturação.

## 1. Servidores HTTP

Os protótipos da etapa 3 viraram servidores HTTP com **a mesma API** nas duas linguagens:

| | Go | Node.js |
|---|---|---|
| Código | [`server-go/server/server.go`](../server-go/server/server.go), [`cmd/server/main.go`](../server-go/cmd/server/main.go) | [`server-node/src/server.js`](../server-node/src/server.js), [`server.js`](../server-node/server.js) |
| Porta padrão | 8081 | 8082 |
| HTTP | `net/http` (biblioteca padrão) | `node:http` (sem framework) |

| Rota | Descrição |
|---|---|
| `POST /reconstruir?cliente=&sinal=&modelo=1\|2&algoritmo=CGNR` | Corpo: o sinal `g` em float64 little-endian (já com o ganho aplicado pelo cliente). Responde quando a imagem fica pronta, com JSON contendo `cliente`, `sinal`, `algoritmo`, `modelo`, `chegada`, `inicio`, `fim`, `espera_ms`, `duracao_ms`, `iteracoes`, `epsilon`, `fila_na_chegada`, `lado` e `f`. Se o pedido for recusado, responde **503** com o cabeçalho `Retry-After`. |
| `GET /status` | Fila, execução, concluídas, recusadas, estimativas de tempo, CPU e memória atuais |
| `GET /relatorio` | Dados do relatório comparativo: nº de imagens, tempo total, tempo médio de reconstrução e de espera, média e moda da fila, CPU média, pico de memória e a série de amostras (a cada 100 ms) |
| `POST /reset` | Zera estatísticas e amostras sem recarregar as matrizes |

O sinal vai em binário, e não em JSON, porque um sinal do modelo 1 tem 50816 valores: são 406 KB em binário contra ~1 MB em JSON, e não há custo de parse.

**Uma reconstrução por vez:** cada reconstrução já usa os 4 threads nos produtos matriz-vetor (etapa 3). Rodar duas ao mesmo tempo só dividiria CPU e banda de memória entre elas. No Node, o pool de workers de cada modelo também não pode ser compartilhado por duas reconstruções simultâneas. Os pedidos que chegam nesse meio-tempo vão para uma **fila FIFO**.

## 2. Algoritmo de controle de saturação

**Controle de admissão** com estimativa de tempo de espera. Ele é avaliado a cada pedido, **antes de ler o corpo**:

```
ao chegar um pedido do modelo m:
    espera = est[m]                                  # a própria reconstrução
           + (alguma em execução ? média(est) : 0)   # a que está rodando
           + Σ est[modelo(j)] para cada j na fila    # as que estão na frente
    se |fila| ≥ FILA_MAX           → 503, Retry-After = média(est)
    se espera > ESPERA_MAX         → 503, Retry-After = espera − ESPERA_MAX
    se RSS + tamanho(g) > MEM_MAX  → 503, Retry-After = média(est)
    senão                          → aceita e enfileira

ao terminar uma reconstrução do modelo m com duração d:
    est[m] = 0,7·est[m] + 0,3·d                      # média móvel exponencial (EWMA)

na inicialização, para cada modelo:
    est[m] = tempo de um CGNR com 10 iterações sobre g = H·1   # calibração
```

| Parâmetro | Padrão | Por quê |
|---|---|---|
| `FILA_MAX` | 20 imagens | Limita a memória da fila (20 × 406 KB ≈ 8 MB) e o tamanho da rajada aceita |
| `ESPERA_MAX` | 30 s | Garante um tempo de resposta máximo: o pedido aceito fica pronto em ~30 s |
| `MEM_MAX` | 3000 MB | A máquina tem 7,9 GB e o servidor já ocupa ~1,7 GB só com as matrizes |

Decisões de projeto:

- **Recusar cedo, e não enfileirar sem limite.** Sem controle, a fila cresce indefinidamente durante uma rajada, e todos os clientes esperam mais. Com o controle, quem é aceito tem um tempo de resposta garantido, e quem é recusado sabe **quando tentar de novo** pelo `Retry-After`.
- **Estimativa por modelo.** Uma imagem do modelo 1 custa ~3–7× mais que uma do modelo 2, então contar só o número de itens na fila daria uma estimativa ruim.
- **Calibração na inicialização.** A primeira versão começava com estimativa 0 e aceitava toda a rajada inicial, porque ainda não tinha nenhuma medida. A calibração faz uma reconstrução de pior caso (10 iterações) por modelo e, no Node, ainda aquece o JIT.
- **Cliente cooperativo.** Ao receber 503, o cliente espera o `Retry-After` com jitter de ±20%, para os clientes não voltarem todos juntos, e reenvia.
- **Descarte do corpo antes do 503.** Na primeira bateria de testes, o servidor Node fechava a conexão enquanto o cliente ainda enviava o sinal, e o cliente recebia `ECONNRESET`. Agora os dois servidores leem e descartam o corpo antes de responder.

## 3. Desenho dos testes

Gerador de carga: [`loadtest/run.js`](../loadtest/run.js). Script dos cenários: [`loadtest/saturacao.sh`](../loadtest/saturacao.sh). Gráficos: [`loadtest/graficos.js`](../loadtest/graficos.js).

- **3 clientes × 15 sinais = 45 envios por cenário.**
- Cada envio sorteia o modelo (1 ou 2), um dos 3 sinais do modelo e se o ganho é aplicado.
- Os intervalos seguem chegadas de Poisson (intervalo exponencial). Os envios são *open-loop*: o cliente não espera a resposta anterior para mandar o próximo.
- O plano é gerado com semente fixa e salvo em [`loadtest/planos/`](../loadtest/planos/), então **os dois servidores recebem exatamente a mesma sequência**.

| Plano | Intervalo médio por cliente | Chegada total | Capacidade do servidor¹ |
|---|---|---|---|
| `moderado` | 4 s | ~0,75 pedido/s (45 em 83 s) | Go ~1,5 img/s · Node ~0,4 img/s |
| `saturado` | 0,3 s | ~7 pedidos/s (45 em 6 s) | idem |

¹ Inverso do tempo médio de reconstrução medido.

| Cenário | Plano | Controle | Cliente reenvia após 503? |
|---|---|---|---|
| A | moderado | não | n/a |
| B | saturado | não | n/a |
| C | saturado | sim | não |
| D | saturado | sim | sim, respeitando `Retry-After` |

Execução: um servidor de cada vez, com as duas matrizes carregadas, no notebook ligado ao carregador (i5-7200U, 4 threads, 7,9 GB de RAM, só ~1,9 GB livres).

## 4. Resultados

| Cenário | Servidor | Imagens | 503 | Tempo total (s) | Reconstrução média (ms) | Espera média na fila (ms) | Latência p95 (s) | Fila média | Fila moda | CPU média | Memória pico (MB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A moderado, sem controle | Go | 45/45 | 0 | 79,3 | 727 | 2.732 | 9,6 | 1,4 | 0 | 23% | 1.685 |
| A moderado, sem controle | Node | 45/45 | 0 | 109,5 | 2.413 | 28.267 | 53,5 | 11,1 | 17 | 63% | 1.735 |
| B saturado, sem controle | Go | 45/45 | 0 | 25,4 | 564 | 12.313 | 20,2 | 21,6 | 18 | 77% | 1.743 |
| B saturado, sem controle | Node | 45/45 | 0 | 113,5 | 2.521 | **65.423** | **107,1** | **25,8** | 39 | 63% | 1.683 |
| C saturado, com controle | Go | 27/45 | 18 | 20,3 | 751 | 7.894 | 16,7 | 10,4 | 7 | 69% | 1.660 |
| C saturado, com controle | Node | 18/45 | 27 | 26,5 | 1.473 | 14.848 | 21,2 | 9,9 | 14 | 63% | 1.750 |
| D saturado, controle + reenvio | Go | 45/45 | 154 | 29,4 | 652 | 10.035 | 25,7 | 15,2 | 20 | 65% | 1.742 |
| D saturado, controle + reenvio | Node | 45/45 | 365 | 95,7 | 2.126 | **21.279** | 90,3 | **9,9** | 5 | 74% | 1.732 |

Como ler as colunas: *Tempo total* vai da primeira chegada até a última imagem pronta. *Latência* é medida no cliente, do primeiro envio até a resposta, incluindo os reenvios. *Fila* são as imagens aguardando, amostradas a cada 100 ms. *503* é o total de recusas recebidas pelos clientes.

### Gráficos (Go em azul, Node em laranja)

![A](../results/saturacao/grafico-A-moderado-sem-controle.svg)
![B](../results/saturacao/grafico-B-saturado-sem-controle.svg)
![C](../results/saturacao/grafico-C-saturado-com-controle.svg)
![D](../results/saturacao/grafico-D-saturado-controle-retry.svg)

## 5. Análise

**Onde está o gargalo.** A saturação aparece no **tempo de espera e no tamanho da fila**, e não na memória. A memória fica estável em ~1,7 GB em todos os cenários, porque é dominada pelas matrizes `H` (1,4 GB + 0,2 GB) carregadas uma única vez. Cada pedido na fila acrescenta só 0,2–0,4 MB, então o limite de 3000 MB só seria atingido com milhares de pedidos enfileirados. Ele fica como proteção contra rajadas muito maiores que as testadas.

**Sem controle (B).** As 45 chegadas em 6 s formam uma fila que só esvazia ao ritmo do servidor:

- **Go:** a fila chega a ~38, e a espera média é de 12 s. Processa as 45 imagens em 25 s.
- **Node:** a fila chega a ~43, e a espera média é de **65 s**. O último cliente espera quase 2 minutos (p95 = 107 s). Com mais clientes ou mais sinais, a espera cresceria sem limite.

Mesmo no cenário moderado (A), o Node já fica parcialmente saturado: chegam ~0,75 pedido/s e ele reconstrói ~0,4 img/s, então a espera média é de 28 s. O Go dá conta da carga moderada com fila média de 1,4.

**Com controle e sem reenvio (C).** O servidor aceita só o que consegue entregar dentro de 30 s e recusa o resto na hora:

- **Go:** aceitou 27 e recusou 18.
- **Node:** aceitou 18 e recusou 27, por ser mais lento.
- A espera média caiu de 12 s para 7,9 s no Go, e de 65 s para 14,8 s no Node.
- A fila ficou limitada (moda 7 e 14).

**Com controle e reenvio (D).** É o comportamento desejado: **todas as 45 imagens são reconstruídas**, e a fila do servidor fica sob controle.

- No Node, a fila média caiu de 25,8 para 9,9, e a espera média de 65 s para 21 s. O tempo total também caiu (95,7 s contra 113,5 s), porque o servidor não gasta CPU com pedidos que ficariam velhos na fila.
- No Go, o tempo total subiu um pouco (29,4 s contra 25,4 s). Os clientes demoram para voltar depois do `Retry-After`, e o servidor fica ocioso em alguns intervalos (CPU média de 65% contra 77%).
- O custo é o número de recusas (154 no Go, 365 no Node): o `Retry-After` mínimo de 1 s faz os clientes consultarem o servidor com frequência.

**Go × Node.** Com o mesmo plano, o Go terminou o cenário saturado em 25 s, e o Node em 114 s (**4,5×**). A reconstrução média é de 0,56 s no Go contra 2,5 s no Node. O Node usa mais CPU por imagem, e a calibração mostrou que a primeira execução do Node é ainda mais lenta (6–9 s no modelo 1) por causa do JIT.

**Limitações da medição.**

- A máquina tinha só ~1,9 GB de RAM livre. Na primeira bateria de testes, feita na bateria do notebook e com pressão de memória, uma reconstrução levou 278 s por causa de paginação. Esses resultados foram descartados.
- Com 2 servidores de 1,7 GB cada, não dá para rodá-los ao mesmo tempo nesta máquina.
- A fila pode passar um pouco de `FILA_MAX` (chegou a 22 no Go). A admissão é decidida antes de ler o corpo, então pedidos simultâneos podem ser aceitos juntos.

## 6. Melhorias possíveis

1. **`Retry-After` = espera estimada total**, e não só o excesso. Isso reduziria o número de 503s, com o custo de deixar o servidor ocioso por mais tempo.
2. **Matriz `H` esparsa (CSR):** a `H` tem só ~25% de valores diferentes de zero. Isso reduziria memória e tempo de reconstrução em até ~4× e aumentaria a capacidade antes da saturação.
3. **`H` em float32:** reduziria a memória pela metade (de 1,6 GB para 0,8 GB), o que alivia a paginação nesta máquina, com uma pequena perda de precisão.
4. **Reservar a vaga na fila no momento da admissão**, para que `FILA_MAX` seja respeitado com exatidão.

## 7. Como executar

```bash
cd server-go && go build -o bin/server.exe ./cmd/server && ./bin/server.exe -addr :8081
```

```bash
cd server-node && node server.js --port 8082
```

Opções de controle: Go `-control=false -max-queue 20 -max-wait 30s -max-mem 3000`; Node `--no-control --max-queue 20 --max-wait 30 --max-mem 3000`.

Bateria completa (inicia e para cada servidor sozinha, leva ~10 min):

```bash
cd loadtest && bash saturacao.sh ambos && node graficos.js
```

Os resultados ficam em `results/saturacao/`. Cada cenário tem uma pasta com `requisicoes.csv`, `resumo.json` e `relatorio-servidor.json`. Também são gerados os gráficos `grafico-*.svg` e a tabela `resumo.md`.
