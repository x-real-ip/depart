# Deployment

De manifests van depart staan **niet** in deze repo maar in
[`x-real-ip/gitops`](https://github.com/x-real-ip/gitops), onder
`manifests/depart/`. Dat is waar Argo CD naar kijkt; manifests hier zouden een
tweede plek zijn om hetzelfde bij te houden.

```
gitops/
├── argocd/apps/depart.yaml            Argo CD Application (namespace tools)
└── manifests/depart/
    ├── base/
    │   ├── cluster.yaml                    CloudNativePG-cluster depart-db
    │   ├── configmap.yaml
    │   ├── sealedsecret.yaml
    │   ├── persistentvolume.yaml           documentenvolume (iSCSI, RWO)
    │   ├── deployment.yaml                 depart-api + depart-web
    │   ├── service.yaml
    │   └── httproute.yaml                  vakantie.lan.stamx.nl
    └── overlay/kustomization.yaml           namespace + image-tags
```

## Wat waar draait

| Onderdeel          | Wat het is                                    | Volume                                    |
| ------------------ | --------------------------------------------- | ----------------------------------------- |
| `depart-web`       | nginx met de gebouwde frontend                | geen                                      |
| `depart-api`       | Fastify, 1 replica, strategy `Recreate`       | `pvc-iscsi-depart-documents` op `/data/documents` |
| `depart-db`        | CloudNativePG `Cluster` (Postgres 18)         | dynamisch via truenas-csi (`truenas-ssd-iscsi`) |

`depart-web` is het enige onderdeel dat van buiten bereikbaar is, via de
`private` gateway op `vakantie.lan.stamx.nl`. De api heeft een ClusterIP-service
die alleen binnen het cluster bestaat; alle verkeer loopt via nginx in
`depart-web`. Het documentenvolume wordt alleen door de api gemount.

## Migraties

De migraties draaien als **initContainer** `migrate` in `depart-api`, uit
dezelfde image als de api zelf:

```
node_modules/.bin/node-pg-migrate --migrations-dir migrations up
```

Omdat het een initContainer is in een deployment met één replica en
`strategy: Recreate`, kan er nooit meer dan één migratie tegelijk lopen, en
start de api pas als de migratie geslaagd is. Mislukt de migratie, dan komt de
pod niet omhoog en blijft de vorige versie staan.

## Uitgaand internet

De api haalt het weer (Open-Meteo), de route (OSRM) en adres-suggesties
(Photon) van publieke diensten. Die hebben geen sleutel nodig, maar de
`depart-api`-pod heeft er wel uitgaand internet voor nodig. Staat dat dicht,
zet dan `EXTERN_ENABLED` in `depart-config` op `"false"`: de app blijft dan
gewoon werken en de schermen melden dat er geen weer-, route- of
adresgegevens zijn.

De frontend haalt daarnaast zelf kaarttegels op bij `tile.openstreetmap.org` —
dat gaat buiten de api om, rechtstreeks vanuit de browser. Staat het netwerk
van de gebruikers dicht voor dat domein, dan blijft de kaart leeg maar de rest
van de app werkt door.

De adressen staan in de ConfigMap en zijn te vervangen door een eigen instantie
(bijvoorbeeld een OSRM of Photon in het cluster) zonder de images opnieuw te
bouwen.

## Rechten op het documentenvolume

De api draait als uid/gid 3001 (aangemaakt in `apps/api/Dockerfile`). De
`securityContext` van de pod zet `runAsUser`, `runAsGroup` en `fsGroup` op 3001,
dus Kubernetes zet de eigenaar van het volume goed bij het mounten. Uploads
worden met mode `0600` weggeschreven. Er is geen wereldleesbare share.

## Eerste keer uitrollen

1. Zvols, targets en extents op TrueNAS aanmaken — zie [`../ansible/README.md`](../ansible/README.md).
   Vanuit de root van de `ansible`-repo:
   ```bash
   ansible-playbook playbooks/truenas_shares.yaml
   ```
2. De images laten bouwen door de workflow (push naar `main` geeft `latest`).
3. De Argo CD Application aanzetten:
   ```bash
   kubectl apply -f gitops/argocd/apps/depart.yaml
   ```
4. Controleren:
   ```bash
   kubectl -n tools get pods -l app=depart-api
   kubectl -n tools port-forward deploy/depart-api 8080:8080
   curl -s localhost:8080/healthz    # {"status":"ok","database":"ok"}
   ```

## Inloggen via Authentik

De api is zelf de OIDC-client (Authorization Code met PKCE). nginx hoeft niets
te weten: alles loopt via `/api/auth/*`.

In Authentik:

1. **Applications → Providers → Create → OAuth2/OpenID Provider**
   - Client type: **Confidential**
   - Redirect URI (strict): `https://vakantie.lan.stamx.nl/api/auth/callback`
   - Scopes: `openid`, `profile`, `email` (de standaard-mappings; `profile`
     geeft bij Authentik ook de claim `groups` mee)
   - Signing key: een certificaat kiezen (RS256)
2. **Applications → Create**, met slug `depart` en deze provider. Wie erin
   mag regel je met een policy/group binding op de applicatie, of met
   `OIDC_ALLOWED_GROUPS` in de api — of allebei.
3. Client-id en -secret overnemen.

In `depart-config` (ConfigMap):

```yaml
OIDC_ISSUER: https://<authentik>/application/o/depart/
OIDC_CLIENT_ID: <client-id>
PUBLIC_URL: https://vakantie.lan.stamx.nl
OIDC_ALLOWED_GROUPS: ""   # optioneel, bijv. "gezin"
```

In `depart-secrets` (SealedSecret) erbij: `OIDC_CLIENT_SECRET`. Zet
`API_TOKEN` voor `depart-web` leeg: die token hoort met OIDC niet meer in de
browser. Op de api mag hij blijven staan voor scripts en `curl`.

De `depart-api`-pod moet Authentik kunnen bereiken op het adres van de issuer
(discovery, tokens en sleutels). Is Authentik even weg, dan start de api
gewoon; inloggen meldt dan dat de inlogdienst onbereikbaar is. Uitloggen in de
app logt ook uit bij Authentik (end-session).

## Secrets

`depart-secrets` bevat `DATABASE_URL` en `API_TOKEN`, `depart-db-credentials`
(type `basic-auth`) bevat `username` en `password` van de databasegebruiker. CNPG
houdt het wachtwoord van de rol `depart` gelijk aan dat secret (`managed.roles`).
Beide zijn SealedSecrets met scope `cluster-wide`. De
platte waardes staan nergens in een repo. Een nieuwe waarde zetten:

```bash
printf '%s' 'de-nieuwe-waarde' > /tmp/w
kubeseal --cert sealed-secret-tls-2.crt --scope cluster-wide --raw --from-file=/tmp/w
rm /tmp/w
```

Let op: `printf '%s'` en niet `echo`, anders komt er een newline in de waarde
terecht en klopt het wachtwoord niet meer.

Wijzig je het wachtwoord in `depart-db-credentials`, dan moet `DATABASE_URL` mee:
daar staat hetzelfde wachtwoord in. De database draait op `depart-db-rw`.
