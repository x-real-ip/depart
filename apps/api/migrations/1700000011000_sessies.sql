-- Up Migration

-- Inloggen via OIDC (bijvoorbeeld Authentik). De cookie bevat een
-- willekeurige sleutel; hier staat alleen de sha256 ervan, zodat een gelekte
-- databasedump geen bruikbare sessies oplevert.
CREATE TABLE sessie (
  sleutel_hash text PRIMARY KEY,
  sub text NOT NULL,
  naam text,
  email text,
  -- Nodig om bij uitloggen ook bij de identity provider uit te loggen.
  id_token text,
  aangemaakt timestamptz NOT NULL DEFAULT now(),
  verloopt timestamptz NOT NULL
);

CREATE INDEX sessie_verloopt_idx ON sessie (verloopt);

-- Een lopende inlogpoging: tussen de redirect naar de identity provider en de
-- terugkeer op /api/auth/callback. De state staat ook in een cookie, zodat een
-- callback alleen werkt in de browser die de inlog begon.
CREATE TABLE oidc_login (
  state text PRIMARY KEY,
  code_verifier text NOT NULL,
  nonce text NOT NULL,
  terug text NOT NULL DEFAULT '/',
  aangemaakt timestamptz NOT NULL DEFAULT now()
);

-- Down Migration

DROP TABLE oidc_login;
DROP TABLE sessie;
