# Parcelas e Assinaturas

App de um assunto só: **compras parceladas e assinaturas mensais do cartão**.
Responde duas perguntas e nada mais — quanto cai na fatura de cada mês e quando
cada compromisso termina.

O que ficou de fora de propósito: compra à vista, estorno, categorias e controle
de limite. Até 29/12/2026 isto era o "Fatura em Ordem", um organizador de fatura
inteiro; o histórico anterior está no git.

Site estático puro — HTML, CSS e um módulo JavaScript. Sem build, sem
dependências instaladas. Os dados ficam no Supabase (Postgres), protegidos por
login e por Row Level Security.

## Rodar localmente

Módulos ES não funcionam via `file://`, então sirva a pasta:

```bash
python3 -m http.server 5173
```

Depois abra <http://localhost:5173>.

## Estrutura

| Arquivo | O que faz |
| --- | --- |
| `index.html` | Marcação: tela de acesso, as duas telas e os diálogos |
| `styles.css` | Tokens de cor/tipografia e todo o visual, claro e escuro |
| `app.js` | Cálculo dos meses, render, acesso e leitura/escrita no Supabase |
| `config.js` | URL e chave publicável do projeto Supabase |
| `supabase/migrations/` | Schema do banco (tabelas + políticas RLS) |

A chave em `config.js` é a **publicável** — ela é feita para ficar no cliente.
Quem protege os dados é o login somado às políticas RLS: cada linha carrega o
`user_id` e só o dono a enxerga.

## As duas telas

- **Este mês** — o valor da fatura escolhida, dividido entre parcelas e
  assinaturas, a lista do que a compõe e as barras dos próximos 12 meses.
- **Tudo que eu pago** — cada compra parcelada com o quanto já foi pago e o
  quanto falta, e cada assinatura com o valor mensal. Quitadas e canceladas
  ficam recolhidas no fim de cada bloco.

Duas cores, sempre com o mesmo significado: **azul = parcela de compra** (tem
fim), **roxo = assinatura** (todo mês, sem fim).

## Banco

Duas tabelas:

- **`entries`** — uma linha por *compromisso*, não por parcela. As parcelas são
  derivadas na hora de exibir. Mudar a compra ajusta todas as suas parcelas.
- **`settings`** — uma linha por usuário: nome do cartão e os dias de fechamento
  e vencimento. As colunas de limite e de categorias continuam na tabela, sem
  uso, para não quebrar linhas antigas.

Valores monetários são **inteiros em centavos**, para não haver erro de ponto
flutuante.

## Regras de negócio

**Ciclo da fatura.** O compromisso fica preso ao ciclo em que foi cadastrado
(coluna `cycle`), escolhido numa lista de meses no formulário — ninguém precisa
saber a regra de virada do fechamento. A data serve só de referência. Linhas
antigas, sem `cycle`, ainda caem pela data: compra até o dia do fechamento entra
na fatura que fecha naquele mês.

**Parcelada.** O valor guardado é o da *parcela*. Uma compra em N parcelas ocupa
N faturas seguidas a partir do ciclo escolhido. Mínimo de 2 parcelas.

**Assinatura.** `recurring = true`: ocupa todas as faturas do ciclo inicial em
diante. `end_cycle` marca o cancelamento e `skips` guarda os meses tirados um a
um ("só neste mês", para quando a cobrança não veio).

## Migrações de dados

Rodam no cliente, em `enterApp()`, marcadas pela coluna `cats_version`. A versão
6 (29/12/2026) apagou do banco as compras à vista e os estornos, baixando antes
um JSON com tudo — a mesma cópia fica no `localStorage` e pode ser baixada de
novo em Ajustes.

## Backup

Ajustes → Cópia de segurança exporta um JSON com tudo e reimporta depois. A
importação faz *upsert* por `id` (reimportar o mesmo arquivo não duplica nada) e
só aceita parceladas e assinaturas.
