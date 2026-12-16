# Backups: "Descargar todo" and the weekly Google Drive copy

Two ways out of the system, both in **Ajustes → Respaldo y exportación**, both
owner-only, both covering **both stores**:

| | What it is | Needs setup? |
|---|---|---|
| **Descargar todo** | One ZIP with every table as Excel (all records + one sheet per month), every photo in named folders, the raw tables as CSV, and a `LEEME.txt` explaining it all. | No. Works as soon as this version is deployed. |
| **Weekly Google Drive backup** | The same structure, kept up to date in a Drive folder called `Soy Única - respaldo`, plus a dated copy of the spreadsheets every week under `Copias semanales/`. | Yes, once: a Google OAuth client (below), then one click on **Conectar Google Drive**. |

Everything runs on the **Cloudflare free plan**. No paid plan is needed.

---

## What's in the archive

```
SoyUnica-respaldo-2026-12-16/
  LEEME.txt                 ← explains every folder and how the IDs connect
  Ajustes.xlsx              ← stores, users (no PINs), plans, commissions, categories
  Bitácora.xlsx             ← the audit log: who changed what, when
  Datos originales/*.csv    ← every database table as-is (money in cents, times in UTC)
  MTY/   CDMX/
    Inventario.xlsx         ← one list (+ a "Fotos" sheet)
    Clientes.xlsx           ← Todo + one sheet per month, + Puntos, Citas
    Ventas.xlsx             ← Todo + per month, + Renglones, Plan de pagos, Ajustes de valor
    Pagos.xlsx              ← Todo + per month (each row says where its receipt photo is)
    Gastos.xlsx             ← Todo + per month
    Índice de fotos.xlsx    ← every photo: full file ID, path, and the record it belongs to
    Fotos/
      Inventario/<code> - <model> [ID 42]/foto 01 [F-1a2b3c4d].webp
      Clientes/<bride> - <folio> [ID 17]/Contrato firmado …, Hoja de medidas …, Pago 2025-03-02 - pago ID 88 …
      Gastos/2025-03/Gasto 2025-03-14 - gasto ID 55 …
      Sin asignar/…          ← photos uploaded but never attached to a record
```

`[ID n]` in a folder name is the database ID of the item or contract; `[F-…]` in
a file name is the first 8 characters of the photo's file ID. An integrator can
rebuild every link from `Índice de fotos.xlsx` or from `Datos originales/`.

## How "Descargar todo" survives a bad connection

The free plan gives each server request about 10 ms of CPU, so the server never
builds the ZIP. It only hands out data in pages of 500 rows and photos one at a
time. The tablet does the rest:

- each photo is saved in the browser's own storage (IndexedDB) as soon as it arrives;
- failed requests retry automatically with growing waits, and pause while offline;
- if the tab is closed, the screen locks or the connection drops, opening
  Ajustes again and tapping **Continuar la descarga** picks up where it stopped.
  Photos already saved are not downloaded again;
- the progress bar shows photos and megabytes;
- once a download finishes, the copies saved on the device delete themselves;
  they only exist to resume an interrupted download.

The ZIP is "stored" (uncompressed), because the photos are already compressed.
It switches to ZIP64 automatically past 4 GB.

---

## One-time setup for Google Drive (the person who deploys does this)

You do this **once**, with the Gmail account created for this project. The
owner does **not** need to connect on her own device: the permission is stored
on the server (encrypted) and the backup then runs for the whole business,
whichever device opens the app.

### 1. Create the OAuth client in Google Cloud

1. Go to <https://console.cloud.google.com>, signed in as the project Gmail.
2. Create a project, for example `Soy Unica respaldo`.
3. **APIs & Services → Library**, search **Google Drive API**, then **Enable**.
4. **Google Auth Platform → Branding** (older consoles call it the OAuth consent screen):
   - User type **External**. App name `Soy Única`. Use the project Gmail as the
     support and developer email.
5. **Data access → Add or remove scopes**: add `.../auth/drive.file`, `openid` and
   `.../auth/userinfo.email`. `drive.file` means the app can only see what it
   creates itself (the backup folder), never the rest of the Drive. It is not
   a sensitive scope, so Google does not require app verification.
6. **Audience → Publish app**, so the status reads **In production**.
   **Don't skip this.** In "Testing" mode Google expires the permission after
   7 days, and the backup would stop by itself every week.
7. **Clients → Create client → Web application**:
   - **Authorized redirect URI**: `https://<your app's address>/api/gdrive/callback`.
     Ajustes shows this exact address in the Drive section while Drive is not
     configured.
   - Copy the **Client ID** and **Client secret**.

### 2. Give them to the Worker

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
```

```bash
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

### 3. Apply the migrations and deploy

```bash
npx wrangler d1 migrations apply soy-unica --remote
```

```bash
npm run build && npx wrangler deploy
```

### 4. Connect

Ajustes → **Respaldo y exportación** → **Conectar Google Drive**. Sign in with
the project Gmail and allow access. You land back in Ajustes with
"Google Drive quedó conectado".

To show the owner how it works, use **Desconectar** (a small link under
"Respaldar ahora"), then connect again. Disconnecting keeps everything already
in Drive. Reconnecting the **same** account continues where it left off.
Connecting a **different** account uploads everything again into the new one.

---

## How the weekly backup runs on the free plan

- **Photos**: the Worker's scheduled job runs every 10 minutes and uploads a
  small batch (about 12 photos, within the free plan's limits). That is roughly
  1,700 photos a day with no device switched on. Each uploaded photo is marked
  in `files.archived_at`. That mark is also what lets the retention cleanup
  delete old photos, because nothing is deleted before it is backed up.
- **Spreadsheets** (Excel, CSV, LEEME): these are too heavy to build within the
  free plan's 10 ms on the server, so the browser builds them. This happens
  automatically, in the background, the first time an owner opens the app
  after 7 days. The current files in Drive are replaced (Drive keeps their
  version history) and a dated copy goes to `Copias semanales/AAAA-MM-DD/`.
- **Respaldar ahora** in Ajustes does both at once, with a progress bar. It is
  useful right after connecting, to upload the whole photo backlog while the
  screen stays open.
- The Drive section in Ajustes shows the last sheet copy, how many photos are
  backed up or pending, and the last error if something failed.

Local development: the redirect URI the Worker computes behind Vite may not
match the address you browse. Set `PUBLIC_URL=http://localhost:5180` in
`.dev.vars` and register `http://localhost:5180/api/gdrive/callback` on the
same OAuth client.
