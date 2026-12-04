# Etapa 2: teste das operações básicas

**Objetivo:** usar as bibliotecas escolhidas na etapa 1 para calcular, seguindo as regras da Álgebra Linear:

- `MN = M · N`
- `aM = a · M`
- `Ma = M · a`

## 1. Implementação

| | Go (servidor compilado) | Node.js (servidor interpretado) |
|---|---|---|
| Biblioteca | [`server-go/linalg/linalg.go`](../server-go/linalg/linalg.go), sobre `gonum/mat` (`Mul`, `Scale`) | [`server-node/src/linalg.js`](../server-node/src/linalg.js), `Float64Array` row-major |
| Programa de teste | [`server-go/cmd/basicops/main.go`](../server-go/cmd/basicops/main.go) | [`server-node/bench/basicops.js`](../server-node/bench/basicops.js) |
| Produto matricial | `mat.Dense.Mul` (GEMM do gonum) | laço na ordem i-k-j, que percorre B e o resultado por linha e aproveita a cache |

Regras implementadas nas duas versões, de forma idêntica:

1. **Leitura de CSV:** cada linha do arquivo é uma linha da matriz. O separador pode ser vírgula, ponto e vírgula, tabulação ou espaço. Linhas com número de colunas diferente geram erro. A versão em Node lê o arquivo por streaming, então serve também para a matriz `H` grande da etapa 3.
2. **Escalar:** um operando `1×1` é tratado como escalar (`a·M` = cada elemento de M multiplicado por a).
3. **Produto matricial:** exige `cols(A) == rows(B)`. Se a condição falha, a operação é rejeitada com erro e não devolve um resultado errado.
4. **Vetores:** no CSV, um vetor vem como uma coluna (`k×1`). Em `a·M`, se `a` é coluna e tem `rows(M)` elementos, usa-se `aᵀ·M` (vetor linha vezes matriz). Em `M·a`, se `a` é linha com `cols(M)` elementos, usa-se `M·aᵀ`. O programa avisa no terminal sempre que faz essa transposição.
5. **Validação:** se receber os resultados esperados, o programa compara pela diferença absoluta máxima, normalizada pela norma 1 do esperado (tolerância padrão de 1e-9). O código de saída é diferente de zero se alguma operação falhar.

## 2. Como executar

O `Dados.zip` do Moodle foi descompactado em `data/dados/`:

```bash
cd server-go
go run ./cmd/basicops -M ../data/dados/M.csv -N ../data/dados/N.csv -a ../data/dados/a.csv -expMN ../data/dados/MN.csv -expaM ../data/dados/aM.csv -atol 0.005 -out ../data/out-go
```

```bash
cd server-node
node bench/basicops.js --M ../data/dados/M.csv --N ../data/dados/N.csv --a ../data/dados/a.csv --expMN ../data/dados/MN.csv --expaM ../data/dados/aM.csv --expMa ../data/out-go/Ma.csv --atol 0.005 --out ../data/out-node
```

Os parâmetros `-exp…` são opcionais. Sem eles, os resultados só são gravados em `out-go/` ou `out-node/`. A comparação aceita o resultado quando a diferença máxima é ≤ `atol` **ou** a diferença relativa é ≤ `tol` (padrão 1e-9).

## 3. Resultado com os dados do Moodle (`Dados.zip`)

Conteúdo do arquivo: `M` e `N` (10×10, inteiros, separados por `;`), `a` (vetor **linha** 1×10) e os resultados esperados `MN` (10×10) e `aM` (1×10). Não há resultado esperado para `Ma`.

| Operação | Dimensão | Go | Node | Observação |
|---|---|---|---|---|
| `MN = M·N` | 10×10 | **OK**, diferença 0 | **OK**, diferença 0 | resultado exato (inteiros) |
| `aM = a·M` | 1×10 | **OK**, diferença máx 4,67e-3 | **OK**, diferença máx 4,67e-3 | o `aM.csv` do professor tem 2 casas decimais, então a diferença é só arredondamento (< 0,005). Ex.: calculado 184,43317, esperado 184,43 |
| `Ma = M·a` | 10×1 | calculado | **OK** contra o Go, diferença máx 5,7e-14 | `a` é linha, então pela regra da Álgebra Linear se usa `M·aᵀ` (10×10 · 10×1) |

Resultado de `Ma` (`M·aᵀ`):

```
261.09487  245.39488  273.26824  259.52840  263.95951
205.66962  189.96963  160.98249  204.10315  208.53426
```

As duas implementações dão o mesmo resultado nas três operações. A única diferença é de 1 ulp (~1e-14) em alguns elementos de `Ma`, porque a ordem das somas em ponto flutuante não é a mesma.

## 4. Testes adicionais (dados sintéticos)

| Caso | Entrada | Resultado esperado | Go | Node |
|---|---|---|---|---|
| Pequeno (conferível à mão) | `M=[[1,2],[3,4]]`, `N=[[5,6],[7,8]]`, `a=[1;2]` | `MN=[[19,22],[43,50]]`, `aM=[7,10]`, `Ma=[5;11]` | OK (dif. 0) | OK (dif. 0) |
| Escalar | mesmas `M`, `N`; `a = 2,5` | `aM = Ma = [[2,5;5],[7,5;10]]` | OK (dif. 0) | OK (dif. 0) |
| Aleatório | `M` 300×300, `N` 300×250, `a` 300×1 | resultado do Go como referência | n/a | OK (dif. 0) |
| Dimensões incompatíveis | `a` 300×250 em `a·M` (M 300×300) | erro | erro, saída 1 | erro, saída 1 |

Tempos no caso aleatório (i5-7200U):

| Operação | Go (gonum) | Node (Float64Array) |
|---|---:|---:|
| `MN` (300×300 · 300×250) | 4,1 ms | 72,9 ms |
| `aM` (1×300 · 300×300) | < 1 ms | 4,9 ms |
| `Ma` (300×300 · 300×1) | 10,2 ms¹ | 1,4 ms |

¹ Uma execução isolada de poucos milissegundos é dominada por alocação e aquecimento. Os números de desempenho que valem para o projeto são os do GEMV na etapa 1.

## 5. Conclusão

As bibliotecas escolhidas na etapa 1 (gonum em Go e `Float64Array` em Node) calculam corretamente as três operações exigidas, seguindo as regras da Álgebra Linear: checam as dimensões, tratam escalar e vetor linha/coluna, e rejeitam operandos incompatíveis. Os resultados conferem com os dados do Moodle.
