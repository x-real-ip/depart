import type { FastifyPluginAsync } from "fastify";
import { query, queryOne } from "../db.js";
import { haalPaginaTitel } from "../paginaTitel.js";
import { toIdee, type IdeeRow } from "../types.js";
import { Fields, NotFoundError, ValidationError, pathUuid } from "../validate.js";

const IDEE_KOLOMMEN = `id, url, naam, notitie, favoriet, created_at`;

/**
 * Een link moet een gewoon webadres zijn: http of https. Geen javascript:,
 * data: of file:, want de app zet hem als klikbare link op het scherm.
 */
function leesUrl(fields: Fields): string {
  return normaliseerUrl(fields.text("url", { max: 2000 }));
}

function normaliseerUrl(waarde: string): string {
  let url: URL;
  try {
    // Zonder schema (bijv. "www.camping.nl/plek") gaan we uit van https.
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(waarde) ? waarde : `https://${waarde}`);
  } catch {
    throw new ValidationError("Dit is geen geldige link");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("Een link begint met http:// of https://");
  }
  if (!url.hostname.includes(".") && url.hostname !== "localhost") {
    throw new ValidationError("Dit is geen geldige link");
  }
  return url.href;
}

/** Vakantie-ideeën: een verlanglijst van links, los van een reis. */
export const ideeRoutes: FastifyPluginAsync = async (app) => {
  app.get("/ideeen", async () => {
    const result = await query<IdeeRow>(
      `SELECT ${IDEE_KOLOMMEN} FROM vakantie_idee ORDER BY favoriet DESC, created_at DESC`,
    );
    return result.rows.map(toIdee);
  });

  /**
   * De titel van de pagina achter een link, als voorstel voor de naam. Het
   * scherm vraagt dit zodra er een link is geplakt; null als er geen titel te
   * vinden is (of de site niet wil).
   */
  app.get("/ideeen/titel", async (request) => {
    const { url } = request.query as { url?: string };
    if (typeof url !== "string" || url.trim() === "" || url.length > 2000) {
      throw new ValidationError("Geef een link mee");
    }
    return { titel: await haalPaginaTitel(normaliseerUrl(url.trim())) };
  });

  app.post("/ideeen", async (request, reply) => {
    const fields = new Fields(request.body);
    const row = await queryOne<IdeeRow>(
      `INSERT INTO vakantie_idee (url, naam, notitie) VALUES ($1, $2, $3)
       RETURNING ${IDEE_KOLOMMEN}`,
      [leesUrl(fields), fields.optionalText("naam", { max: 160 }), fields.optionalText("notitie", { max: 1000 })],
    );
    reply.code(201);
    return toIdee(row!);
  });

  app.patch("/ideeen/:id", async (request) => {
    const id = pathUuid((request.params as { id?: string }).id);
    const fields = new Fields(request.body);
    const bestaand = await queryOne<IdeeRow>(
      `SELECT ${IDEE_KOLOMMEN} FROM vakantie_idee WHERE id = $1`,
      [id],
    );
    if (!bestaand) throw new NotFoundError("Dit idee bestaat niet");

    const url = fields.has("url") ? leesUrl(fields) : bestaand.url;
    const naam = fields.has("naam") ? fields.optionalText("naam", { max: 160 }) : bestaand.naam;
    const notitie = fields.has("notitie")
      ? fields.optionalText("notitie", { max: 1000 })
      : bestaand.notitie;
    const favoriet = fields.has("favoriet") ? fields.boolean("favoriet") : bestaand.favoriet;

    const row = await queryOne<IdeeRow>(
      `UPDATE vakantie_idee SET url = $2, naam = $3, notitie = $4, favoriet = $5 WHERE id = $1
       RETURNING ${IDEE_KOLOMMEN}`,
      [id, url, naam, notitie, favoriet],
    );
    return toIdee(row!);
  });

  app.delete("/ideeen/:id", async (request, reply) => {
    const id = pathUuid((request.params as { id?: string }).id);
    const result = await query(`DELETE FROM vakantie_idee WHERE id = $1`, [id]);
    if (result.rowCount === 0) throw new NotFoundError("Dit idee bestaat niet");
    reply.code(204);
    return null;
  });
};
