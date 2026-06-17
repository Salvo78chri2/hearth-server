# Modulo "Campagne" — raccolta dati clienti

Strumento per raccogliere in modo strutturato le informazioni dei clienti che
aderiscono a una campagna marketing (applicazione vetrofanie, giornate di
training, ecc.). Nasce per sostituire i Google Form / fogli Excel condivisi —
come `VETROFANIE_PHARMA_2CVS26` — mantenendone la semplicità ma risolvendone i
limiti.

## Perché non è "solo un Google Form"

I tre problemi del foglio Excel condiviso e come vengono risolti:

| Problema del foglio Excel | Soluzione nel modulo |
| --- | --- |
| **Dati cancellati per errore, persi per sempre** | Le righe **non vengono mai eliminate fisicamente** dai flussi normali: `DELETE` esegue una *soft delete* (la riga viene nascosta, non distrutta) e può essere ripristinata. Ogni modifica/cancellazione è registrata in un **audit log immutabile** con uno *snapshot* completo, quindi anche una cancellazione definitiva (`purge`) resta ricostruibile dal log. |
| **Tutti possono toccare tutto** | **Ruoli per campagna**: `owner`, `supervisor`, `contributor` (area manager), `viewer` (es. partner esterno trade marketing). Gli area manager inseriscono dati e modificano solo i propri; solo supervisor/owner possono eliminare. |
| **Ogni campagna = nuovo foglio fatto a mano** | **Form builder**: ogni campagna definisce i propri campi (tipo, obbligatorietà, opzioni, sezioni). Una nuova campagna non richiede modifiche al database. |

In più: stato di revisione delle righe (`draft` → `submitted` → `approved` /
`rejected`), **export CSV** pronto per le società di servizi esterne, e un
**link pubblico opzionale** (stile Google Form) per la raccolta da esterni.

## Modello dati

- **`campaigns`** — la campagna (nome, `slug` per il link, stato, cliente,
  date, proprietario, flag link pubblico). Soft-delete con `deleted_at`.
- **`campaign_fields`** — definizione dei campi del modulo (form builder):
  `key`, `label`, `type`, `required`, `options`, `section`, `position`.
- **`campaign_collaborators`** — chi accede alla campagna e con quale ruolo.
- **`campaign_submissions`** — le righe raccolte. I valori dei campi sono in
  `data` (JSONB, indicizzati per `key`). Soft-delete con `deleted_at` /
  `deleted_by_id`.
- **`campaign_audit_log`** — traccia immutabile di ogni `create` / `update` /
  `delete` / `restore` / `status_change` / `purge`, con snapshot.

A livello piattaforma, `users.role` (`user` | `admin`): gli `admin` (team
marketing Difar) possono creare e gestire qualunque campagna.

### Tipi di campo supportati

`text`, `textarea`, `number`, `date`, `select`, `multiselect`, `boolean`,
`email`, `phone`. I valori vengono validati e normalizzati al salvataggio
(email, numeri, opzioni delle select, ecc.).

## Ruoli e permessi

| Capacità | viewer | contributor | supervisor | owner / admin |
| --- | :-: | :-: | :-: | :-: |
| Vedere campagna e righe | ✅ | ✅ | ✅ | ✅ |
| Export CSV | ✅ | ✅ | ✅ | ✅ |
| Inserire righe | — | ✅ | ✅ | ✅ |
| Modificare le proprie righe | — | ✅ | ✅ | ✅ |
| Modificare qualunque riga | — | — | ✅ | ✅ |
| Eliminare / ripristinare (soft) | — | — | ✅ | ✅ |
| Cambiare stato (approva/rifiuta) | — | — | ✅ | ✅ |
| Gestire campi, collaboratori, impostazioni | — | — | — | ✅ |
| Cancellazione definitiva (`purge`) | — | — | — | ✅ |

## API (autenticata, prefisso `/api`)

Tutte le rotte richiedono `Authorization: Bearer <access_token>`.

**Campagne**
- `POST /campaigns` — crea campagna *(solo admin)*. Body: `name`,
  `description?`, `clientName?`, `status?`, `startsAt?`, `endsAt?`,
  `allowPublicSubmissions?`, `fields?[]`.
- `GET /campaigns` — elenco delle campagne visibili (`?includeDeleted=true`).
- `GET /campaigns/:id` — dettaglio con campi e collaboratori.
- `PATCH /campaigns/:id` — modifica impostazioni *(manage)*.
- `DELETE /campaigns/:id` — soft-delete *(manage)*.
- `POST /campaigns/:id/restore` — ripristina *(manage)*.

**Campi (form builder)** — *manage*
- `POST /campaigns/:id/fields`
- `PATCH /campaigns/:id/fields/:fieldId`
- `DELETE /campaigns/:id/fields/:fieldId`

**Collaboratori** — *manage* (lettura: view)
- `GET /campaigns/:id/collaborators`
- `POST /campaigns/:id/collaborators` — body `{ email, role }`
- `PATCH /campaigns/:id/collaborators/:userId` — body `{ role }`
- `DELETE /campaigns/:id/collaborators/:userId`

**Righe (submissions)**
- `POST /campaigns/:id/submissions` — body `{ data, area?, status? }` *(submit)*
- `GET /campaigns/:id/submissions` — filtri `status`, `area`, `q`,
  `includeDeleted`, `limit`, `offset`
- `GET /campaigns/:id/submissions/:sid`
- `PATCH /campaigns/:id/submissions/:sid` — body `{ data?, area? }`
- `POST /campaigns/:id/submissions/:sid/status` — body `{ status }` *(supervisor+)*
- `DELETE /campaigns/:id/submissions/:sid` — soft-delete *(supervisor+)*
- `POST /campaigns/:id/submissions/:sid/restore` — ripristina *(supervisor+)*
- `DELETE /campaigns/:id/submissions/:sid/purge` — definitivo *(owner/admin)*

**Audit & report**
- `GET /campaigns/:id/audit` — storico modifiche *(supervisor+)*
- `GET /campaigns/:id/export.csv` — report CSV (UTF-8 con BOM, apribile in
  Excel). Filtri `status`, `area`, `includeDeleted`, `delimiter`.

## Link pubblico (opzionale, stile Google Form)

Se `allowPublicSubmissions = true`, la campagna riceve un `publicToken` e il
modulo è compilabile **senza login** all'indirizzo esterno (es.
`https://xxxx.difar.it/c/<token>`), con rate-limit più stringente.

- `GET /public/campaigns/:token` — definizione del modulo
- `POST /public/campaigns/:token/submissions` — invio anonimo

## Setup

```bash
# 1. Applica le migrazioni (crea le tabelle + users.role)
npm run db:migrate            # locale (connessione diretta)
npm run db:migrate:prod       # in produzione (build già compilata)

# 2. (Opzionale) Carica la campagna d'esempio "Vetrofanie Pharma 2CVS26"
DATABASE_URL=... npm run db:seed:campaign
```

Il seed crea un utente admin (`admin@difar.it` di default — stampa la password
generata), la campagna con i campi che ricalcano le colonne del foglio Excel e
alcune righe di esempio prese dal file originale.

## Prossimi passi suggeriti

- Export **XLSX** nativo (oltre al CSV) e invio schedulato del report.
- Inviti via email per collaboratori non ancora registrati (oggi devono avere
  un account esistente).
- Notifiche (es. quando una riga viene approvata/rifiutata).
- Frontend di compilazione/gestione da agganciare al catalogo `*.difar.it`.
