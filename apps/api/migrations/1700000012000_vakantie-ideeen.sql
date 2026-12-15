-- Up Migration

-- Vakantie-ideeën: links naar plekken waar je misschien heen wilt, los van een
-- reis. Bewust geen trip_id — het is een verlanglijst die over alle reizen
-- heen blijft bestaan, ook als er nog geen reis is.
CREATE TABLE vakantie_idee (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url         text NOT NULL,
  naam        text,
  notitie     text,
  favoriet    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vakantie_idee_url_is_http CHECK (url ~ '^https?://')
);

CREATE INDEX vakantie_idee_favoriet_created_at_idx ON vakantie_idee (favoriet DESC, created_at DESC);

CREATE TRIGGER vakantie_idee_set_updated_at BEFORE UPDATE ON vakantie_idee
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Down Migration

DROP TRIGGER IF EXISTS vakantie_idee_set_updated_at ON vakantie_idee;
DROP TABLE IF EXISTS vakantie_idee;
