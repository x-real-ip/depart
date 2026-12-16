# Depart

**English** | [Nederlands](README.nl.md)

Preparation app for a camping holiday by car. One question, one answer:
**am I ready to leave?**

Not a booking site and not a travel journal. What it does have: documents with a
validity status, packing lists you tick off, the legs of the drive and the
emergency numbers you need along the way.

The app's interface is in Dutch; this README gives the Dutch names where they
matter.

## What's in it

| Screen                         | What you do there                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| **Overzicht** (overview)       | Departure board with a split-flap countdown, the campsite, the weather and the route |
| **Documenten** (documents)     | Upload passports and insurance papers, see their validity, view and delete them     |
| **Inpaklijst** (packing list)  | Your own lists with your own names, unlimited items, a progress bar and a default list |
| **Onderweg** (on the road)     | Legs and overnight stays (draggable), mandatory items in the car, emergency numbers |

Multiple trips can exist side by side; you switch between them at the top.

Separate from the trips are the **holiday ideas** (the *Ideeën* button at the
top, also reachable without a trip): a wish list of links to places you might
want to go — a campsite, a holiday home, an article — each with its own name, a
note and a star for favourites. When you paste a link, the api fetches that
page's title (og:title, otherwise `<title>`) and shows it below the name field;
*Overnemen* (use this) makes it the name. To do this the api reads only the head
of the page, follows at most five redirects and refuses internal addresses
(localhost, 10.x, 192.168.x and the like), so a link cannot be used to look
around your own network. `EXTERN_ENABLED=false` turns this off as well.

## Live travel information

Three things come from outside, from services that need no key:

- **Weather** — the day and night temperature, wind force and chance of rain for
  every day of the stay, both at the destination and at home (Open-Meteo). If
  the trip is more than sixteen days away, the screen shows the coming week
  instead and says so.
- **Route and map** — the driving distance and time from home, via every
  overnight stay along the way, to the final destination (OSRM), with a map
  (OpenStreetMap) showing the starting point, every overnight stay and the
  destination as coloured dots, connected by the actual road. A stop without an
  overnight stay is not counted: it lies on the route and would split up the
  legs unnecessarily.
- **Address autocomplete** — for the home address, the destination (the
  campsite, for example) and an overnight stay you can type and pick from
  suggestions (Photon, built on OpenStreetMap). If you pick a suggestion, the
  address is **confirmed**: its coordinates are known, which makes the route and
  the map more accurate than the centre of a city would. If you keep typing
  without picking one, the address counts as unconfirmed again, and the app
  looks up the place name itself on the next weather or route request — exactly
  as it does when you don't use the autocomplete.

Coordinates are stored with the trip or the leg, not looked up again every time.
If you change a place name or address without picking a new suggestion, the old
coordinates are dropped and looked up again later.

A service that is down cannot break the app: the endpoints always return an
answer, including the reason why there is no data — which is explicitly
something different from "this place name does not exist". Nothing more than a
place name, address or coordinate ever leaves the app — no trip names, travellers
or documents, and the autocomplete search term is not even logged anywhere (it
may be a home address).

## Structure

```
apps/api/     Fastify + TypeScript, Postgres, migrations with node-pg-migrate
apps/web/     React + Vite + TypeScript + Tailwind
ansible/      How the storage on TrueNAS is created (reuses the ansible repo)
deploy/       What the deployment looks like (manifests live in the gitops repo)
```

The frontend talks to the server only through `apps/web/src/lib/api.ts`; the
rest of the app never touches `fetch`. nginx (production) or the Vite proxy
(local) forwards `/api` to the api, so there is no hostname anywhere in the code.

The map uses [Leaflet](https://leafletjs.com/) with OpenStreetMap tiles — no key
needed, but a noticeable addition to the bundle size (~125 kB gzipped, was
~75 kB). That is the price of a map without a key or your own tile server.

## Running locally

```bash
cp .env.example .env
docker compose up --build
```

The app is then available at <http://localhost:8080>. The migrations run as a
separate step before the api starts, exactly as in Kubernetes.

To work on the frontend only, with the api from compose:

```bash
cd apps/web && npm install && npm run dev
```

## Environment variables

The api reads everything from the environment; nothing is hardcoded.

| Variable               | Required  | Purpose                                                         |
| ---------------------- | --------- | --------------------------------------------------------------- |
| `DATABASE_URL`         | yes       | Connection to Postgres. Never logged.                           |
| `DOCUMENTS_PATH`       | yes       | Directory on the mounted volume that holds the files            |
| `PORT`                 | no        | Defaults to 8080                                                |
| `API_TOKEN`            | no        | Bearer token on `/api/*`, also alongside OIDC (for scripts). Empty = off. |
| `OIDC_ISSUER`          | no        | Enables login via OIDC, e.g. `https://<authentik>/application/o/depart/` |
| `OIDC_CLIENT_ID`       | with OIDC | Client ID of the provider in Authentik                          |
| `OIDC_CLIENT_SECRET`   | with OIDC | Client secret (confidential client)                             |
| `PUBLIC_URL`           | with OIDC | Address of the app in the browser, e.g. `https://vakantie.lan.stamx.nl` |
| `OIDC_ALLOWED_GROUPS`  | no        | Comma-separated groups that are allowed in (`groups` claim). Empty = everyone the provider lets through |
| `OIDC_SCOPES`          | no        | Defaults to `openid profile email`                              |
| `SESSION_HOURS`        | no        | How long a session is valid (defaults to 336 = 14 days)         |
| `LOG_LEVEL`            | no        | `debug`, `info` (default), `warn` or `error`                    |
| `EXTERN_ENABLED`       | no        | `false` turns off weather and route; the app keeps working      |
| `GEOCODING_URL`        | no        | Open-Meteo geocoding; override to use your own instance         |
| `WEATHER_URL`          | no        | Open-Meteo forecast                                             |
| `ROUTING_URL`          | no        | OSRM; override to use your own router                           |
| `ADDRESS_AUTOCOMPLETE_URL` | no    | Photon; address autocomplete for home address, destination and overnight stays |
| `EXTERN_CACHE_MINUTES` | no        | How long a response stays in memory (defaults to 30)            |

The frontend gets `API_TOKEN` and `APP_TITLE` rendered into `env.js` when the
container starts, so the same image works in every environment.

## Data model

`trip` is the root; everything hangs off it with a foreign key and
`on delete cascade`. If you delete a trip, its travellers, documents, packing
lists, legs and emergency numbers go with it — and the api then also removes the
directory with the files from disk.

`traveler_id` on a document may be empty. That means it belongs to the whole
family or to the car, such as the green card or the gas bottle.

A `stop` is either a break of a few hours or an overnight stay along the way
(`overnachting = true`, with an address and a number of nights). Only overnight
stays are points on the route.

A `pack_list` is a packing list with a name of your choice — Gear, Groceries,
Photography, anything — and can optionally belong to one traveller
(`traveler_id`, optional here too). Unlimited lists per trip, unlimited items per
list. If you delete a traveller, the lists that belong to them go too, and with
those their items (a double cascade: via `pack_list.traveler_id` and then via
`pack_item.pack_list_id`).

Besides `thuisplaats`/`bestemming` (home town/destination: a city, required, for
the weather and the header) there is `thuisadres`/`bestemming_adres` (home
address/destination address: optional, more precise — for the route and the map).
Coordinates (`thuis_lat`/`thuis_lon`, `bestemming_lat`/`bestemming_lon`, and
`lat`/`lon` on `stop`) come about in two ways: **verified**, through a suggestion
picked from the address autocomplete, or **lazily**, because the api looks up the
city itself as soon as the weather or the route is needed. Both fill the same
columns; the difference is in the `*Geverifieerd` (verified) flag the api
returns, which is purely informative for the interface.

`vakantie_idee` (holiday idea) is the exception to "everything hangs off `trip`":
an idea belongs to no trip at all and stays when you delete a trip. Only `http`
and `https` links are stored (also enforced in the database), because the app
puts them on screen as clickable links.

The **status of a document** is not in the database but is calculated:

- **ontbreekt** (missing) — no file has been uploaded
- **let op** (attention) — `geldig_tot` (valid until) falls within six months
  after the return date
- **geldig** (valid) — everything else

## Documents: where they are and how to restore them

The files are **not** in the database. The database holds only the relative path,
the original file name, the MIME type and the size.

Physically:

| Where            | What                                                           |
| ---------------- | -------------------------------------------------------------- |
| TrueNAS          | zvol `ssd/containers/k8s/depart-documents`, via iSCSI          |
| Kubernetes       | `pvc-iscsi-depart-documents`, mounted only by `depart-api`     |
| In the container | `/data/documents/<tripId>/<documentId>.<ext>`, mode `0600`     |

Snapshots: daily at 03:00, kept for fourteen days. Restoring is described step by
step in [`ansible/README.md`](ansible/README.md) (in Dutch).

## Security

This app holds passport scans. That is why:

- **Not public.** `depart-web` is attached to the `private` gateway at
  `vakantie.lan.stamx.nl` and can only be reached from inside the local network.
- **Login via Authentik (OIDC).** If `OIDC_ISSUER` is set, you must be logged in
  for everything under `/api` (except `/api/auth/*`). The api handles the
  Authorization Code flow with PKCE itself; Authentik's tokens never reach the
  browser. The browser only gets an httpOnly cookie (`SameSite=Lax`, `Secure`
  over https) with a random key, of which the `sessie` table stores only the
  sha256. Modifying requests with an `Origin` other than `PUBLIC_URL` are
  refused. The optional bearer token (`API_TOKEN`) keeps working alongside this
  for scripts. For setup, see
  [`deploy/README.md`](deploy/README.md#inloggen-via-authentik) (in Dutch).
- **Documents always go through the api**, at `/api/documents/:id/bestand`. There
  is no static file with a guessable URL. The response gets
  `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store` and
  `Content-Security-Policy: default-src 'none'; sandbox`.
- **The file type is checked by content**, not by the extension or the
  content type sent along. Only pdf, jpeg, png and heic, up to 20 MB. A text file
  named `paspoort.pdf` does not get through.
- **The name on disk does not come from the user.** Files are named
  `<documentId>.<ext>`; the name you saw is only a label in the database.
- **File names, document contents, address search terms and the full
  `DATABASE_URL` are not logged.** The `Authorization` and `Cookie` headers are
  kept out of the logs, and of each request only the path is logged — never the
  query string, because `/api/adressen?q=...` may contain a home address.
- **Only the app can access the files.** The api runs as uid/gid 3001 and the
  volume gets the same owner through `fsGroup`.

## Infrastructure

- **Storage on TrueNAS** — [`ansible/README.md`](ansible/README.md) (in Dutch)
- **Deployment in Kubernetes** — [`deploy/README.md`](deploy/README.md) (in Dutch)

## CI/CD

| Workflow               | When                     | What                                                                                                 |
| ---------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `build.yaml`           | every push, PRs to main  | typecheck + build, migrations against a real Postgres with a `/healthz` check, then images to GHCR   |
| `yamllint.yaml`        | every push, PRs to main  | reuses the yamllint workflow from `x-real-ip/github-actions`                                         |
| `labeler.yaml`         | on a PR                  | labels based on changed files                                                                        |
| `release-drafter.yaml` | push to main             | keeps the release notes up to date                                                                   |

The images are called `ghcr.io/x-real-ip/depart-web` and
`ghcr.io/x-real-ip/depart-api`. `main` produces `latest`, and every commit also
gets a `sha-` tag to pin to.

## Not built yet

- Travel advice per country from the Dutch Ministry of Foreign Affairs
- Offline use on the road as a PWA
