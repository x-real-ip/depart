/**
 * Inloggen via OIDC (Authorization Code met PKCE), bijvoorbeeld met Authentik.
 *
 * De api is hier de client, niet de browser: de tokens van de identity
 * provider komen nooit in de browser terecht. Na het inloggen krijgt de
 * browser alleen een httpOnly-cookie met een willekeurige sessiesleutel; in de
 * database staat daarvan de sha256.
 *
 * Alles loopt via /api/auth/*, dus nginx hoeft er niets voor te weten: dat
 * stuurt /api al door naar de api.
 */

import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as oidc from "openid-client";
import { config } from "./config.js";
import { query, queryOne } from "./db.js";

const SESSIE_COOKIE = "depart_sessie";
const LOGIN_COOKIE = "depart_login";
/** Hoe lang je hebt tussen "inloggen" en terugkomen van de identity provider. */
const LOGIN_MINUTEN = 10;

type OidcConfig = NonNullable<typeof config.oidc>;

export interface Gebruiker {
  sub: string;
  naam: string | null;
  email: string | null;
}

// --- Discovery -------------------------------------------------------------

let discovery: Promise<oidc.Configuration> | null = null;

/**
 * Haalt de configuratie van de identity provider één keer op. Mislukt dat
 * (Authentik even onbereikbaar), dan probeert de volgende aanvraag het
 * opnieuw — de api zelf start gewoon, zodat /healthz blijft werken.
 */
function idp(instellingen: OidcConfig): Promise<oidc.Configuration> {
  if (discovery === null) {
    discovery = oidc
      .discovery(new URL(instellingen.issuer), instellingen.clientId, instellingen.clientSecret)
      .catch((error: unknown) => {
        discovery = null;
        throw error;
      });
  }
  return discovery;
}

// --- Hulpjes ---------------------------------------------------------------

function hash(sleutel: string): string {
  return createHash("sha256").update(sleutel).digest("hex");
}

function cookieOpties(instellingen: OidcConfig, pad: string, maxAgeSeconden: number) {
  return {
    path: pad,
    httpOnly: true,
    secure: instellingen.publicUrl.startsWith("https://"),
    sameSite: "lax" as const,
    maxAge: maxAgeSeconden,
  };
}

/** Alleen een pad binnen de app, nooit een andere site (open redirect). */
function veiligTerug(waarde: unknown): string {
  if (typeof waarde !== "string") return "/";
  if (!waarde.startsWith("/") || waarde.startsWith("//") || waarde.startsWith("/\\")) return "/";
  if (waarde.startsWith("/api/")) return "/";
  return waarde;
}

/**
 * Een wijzigende aanvraag met een sessiecookie moet van de app zelf komen.
 * SameSite=Lax houdt andere sites al tegen; dit houdt ook andere apps op
 * hetzelfde domein (zelfde "site") tegen.
 */
function originKlopt(request: FastifyRequest, instellingen: OidcConfig): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  return origin === new URL(instellingen.publicUrl).origin;
}

function foutpagina(reply: FastifyReply, status: number, tekst: string): FastifyReply {
  const html = `<!DOCTYPE html><html lang="nl"><meta charset="utf-8"><title>Inloggen</title>
<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
<p>${tekst}</p><p><a href="/api/auth/login">Opnieuw inloggen</a></p></body></html>`;
  return reply.code(status).type("text/html; charset=utf-8").header("Cache-Control", "no-store").send(html);
}

async function zoekSessie(request: FastifyRequest): Promise<Gebruiker | null> {
  const sleutel = request.cookies[SESSIE_COOKIE];
  if (!sleutel) return null;
  return queryOne<Gebruiker>(
    `SELECT sub, naam, email FROM sessie WHERE sleutel_hash = $1 AND verloopt > now()`,
    [hash(sleutel)],
  );
}

function groepenUit(claims: Record<string, unknown>): string[] {
  const groepen = claims.groups;
  return Array.isArray(groepen) ? groepen.filter((g): g is string => typeof g === "string") : [];
}

// --- Toegang tot /api ------------------------------------------------------

/**
 * Bepaalt of een aanvraag op /api/* door mag:
 *
 * - /api/auth/* is altijd bereikbaar (anders kun je niet inloggen);
 * - de bearer-token uit API_TOKEN werkt altijd, voor scripts en curl;
 * - met OIDC aan: een geldige sessiecookie;
 * - zonder OIDC en zonder API_TOKEN: open, zoals altijd.
 */
export async function toegangHook(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
  if (!request.url.startsWith("/api/")) return;
  if (request.url.startsWith("/api/auth/")) return;

  if (config.apiToken && request.headers.authorization === `Bearer ${config.apiToken}`) return;

  const instellingen = config.oidc;
  if (instellingen !== null) {
    const gebruiker = await zoekSessie(request);
    if (gebruiker !== null) {
      if (originKlopt(request, instellingen)) return;
      reply.code(403);
      return reply.send({ error: "Deze aanvraag komt niet van de app" });
    }
    reply.code(401);
    // "login: true" vertelt de frontend dat hij naar het inlogscherm moet.
    return reply.send({ error: "Je bent niet ingelogd", login: true });
  }

  if (!config.apiToken) return;
  reply.code(401);
  return reply.send({ error: "Geen toegang" });
}

// --- Routes ----------------------------------------------------------------

export async function authRoutes(app: FastifyInstance): Promise<void> {
  /** Wie ben ik? Ook bereikbaar zonder sessie, zodat de app weet wat te doen. */
  app.get("/auth/me", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (config.oidc === null) return { oidc: false, ingelogd: true, gebruiker: null };
    const gebruiker = await zoekSessie(request);
    return { oidc: true, ingelogd: gebruiker !== null, gebruiker };
  });

  app.get<{ Querystring: { terug?: string } }>("/auth/login", async (request, reply) => {
    const instellingen = config.oidc;
    if (instellingen === null) return reply.redirect("/");

    let idpConfig: oidc.Configuration;
    try {
      idpConfig = await idp(instellingen);
    } catch (error) {
      request.log.error({ err: error }, "Identity provider niet bereikbaar");
      return foutpagina(reply, 502, "De inlogdienst is op dit moment niet bereikbaar.");
    }

    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);

    // Opruimen van inlogpogingen die nooit terugkwamen.
    await query(`DELETE FROM oidc_login WHERE aangemaakt < now() - make_interval(mins => $1)`, [
      LOGIN_MINUTEN,
    ]);
    await query(
      `INSERT INTO oidc_login (state, code_verifier, nonce, terug) VALUES ($1, $2, $3, $4)`,
      [state, codeVerifier, nonce, veiligTerug(request.query.terug)],
    );

    const url = oidc.buildAuthorizationUrl(idpConfig, {
      redirect_uri: instellingen.redirectUri,
      scope: instellingen.scope,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      nonce,
    });

    reply.setCookie(LOGIN_COOKIE, state, cookieOpties(instellingen, "/api/auth", LOGIN_MINUTEN * 60));
    reply.header("Cache-Control", "no-store");
    return reply.redirect(url.href);
  });

  app.get<{ Querystring: { state?: string; error?: string } }>(
    "/auth/callback",
    async (request, reply) => {
      const instellingen = config.oidc;
      if (instellingen === null) return reply.redirect("/");

      const state = request.query.state;
      const cookieState = request.cookies[LOGIN_COOKIE];
      reply.clearCookie(LOGIN_COOKIE, { path: "/api/auth" });

      if (request.query.error) {
        // Bijvoorbeeld access_denied als Authentik je niet tot de app toelaat.
        request.log.warn({ oidcFout: request.query.error }, "Inloggen geweigerd");
        return foutpagina(reply, 403, "Inloggen is niet gelukt of geweigerd.");
      }
      if (!state || state !== cookieState) {
        return foutpagina(reply, 400, "Deze inlogpoging hoort niet bij deze browser of is verlopen.");
      }

      const poging = await queryOne<{ code_verifier: string; nonce: string; terug: string }>(
        `DELETE FROM oidc_login
          WHERE state = $1 AND aangemaakt > now() - make_interval(mins => $2)
          RETURNING code_verifier, nonce, terug`,
        [state, LOGIN_MINUTEN],
      );
      if (poging === null) {
        return foutpagina(reply, 400, "Deze inlogpoging is verlopen.");
      }

      let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
      let idpConfig: oidc.Configuration;
      try {
        idpConfig = await idp(instellingen);
        // De callback-URL zoals de browser hem zag; de querystring bevat code en state.
        const huidig = new URL(request.url, instellingen.publicUrl);
        tokens = await oidc.authorizationCodeGrant(idpConfig, huidig, {
          pkceCodeVerifier: poging.code_verifier,
          expectedState: state,
          expectedNonce: poging.nonce,
          idTokenExpected: true,
        });
      } catch (error) {
        request.log.error({ err: error }, "Code-uitwisseling met de identity provider mislukt");
        return foutpagina(reply, 502, "Inloggen is niet gelukt.");
      }

      let claims: Record<string, unknown> = { ...(tokens.claims() ?? {}) };
      const sub = claims.sub as string;

      // Naam, e-mail en groepen staan bij Authentik al in het id-token, maar
      // niet elke provider doet dat: vul aan uit userinfo als ze ontbreken.
      if (claims.groups === undefined || claims.email === undefined) {
        try {
          const userinfo = await oidc.fetchUserInfo(idpConfig, tokens.access_token, sub);
          claims = { ...userinfo, ...claims };
        } catch (error) {
          request.log.warn({ err: error }, "Userinfo ophalen mislukt");
        }
      }

      if (instellingen.allowedGroups.length > 0) {
        const groepen = groepenUit(claims);
        if (!groepen.some((groep) => instellingen.allowedGroups.includes(groep))) {
          request.log.warn({ sub }, "Ingelogd, maar niet in een toegestane groep");
          return foutpagina(reply, 403, "Je account heeft geen toegang tot deze app.");
        }
      }

      const naam =
        (claims.name as string | undefined) ??
        (claims.preferred_username as string | undefined) ??
        null;
      const email = (claims.email as string | undefined) ?? null;

      // Een eerdere sessie in deze browser vervalt; verlopen sessies gaan weg.
      const oudeSleutel = request.cookies[SESSIE_COOKIE];
      if (oudeSleutel) await query(`DELETE FROM sessie WHERE sleutel_hash = $1`, [hash(oudeSleutel)]);
      await query(`DELETE FROM sessie WHERE verloopt < now()`);
      const sleutel = randomBytes(32).toString("base64url");
      await query(
        `INSERT INTO sessie (sleutel_hash, sub, naam, email, id_token, verloopt)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6))`,
        [hash(sleutel), sub, naam, email, tokens.id_token ?? null, instellingen.sessionHours],
      );

      request.log.info({ sub }, "Ingelogd");
      reply.setCookie(
        SESSIE_COOKIE,
        sleutel,
        cookieOpties(instellingen, "/", Math.round(instellingen.sessionHours * 3600)),
      );
      reply.header("Cache-Control", "no-store");
      return reply.redirect(poging.terug);
    },
  );

  /**
   * Uitloggen: de sessie weg, en daarna ook bij de identity provider, anders
   * ben je met één klik op "inloggen" meteen weer binnen.
   */
  app.post("/auth/logout", async (request, reply) => {
    const instellingen = config.oidc;
    if (instellingen === null) return reply.redirect("/", 303);
    if (!originKlopt(request, instellingen)) {
      reply.code(403);
      return { error: "Deze aanvraag komt niet van de app" };
    }

    const sleutel = request.cookies[SESSIE_COOKIE];
    let idToken: string | null = null;
    if (sleutel) {
      const rij = await queryOne<{ id_token: string | null }>(
        `DELETE FROM sessie WHERE sleutel_hash = $1 RETURNING id_token`,
        [hash(sleutel)],
      );
      idToken = rij?.id_token ?? null;
    }
    reply.clearCookie(SESSIE_COOKIE, { path: "/" });

    let bestemming = "/";
    try {
      const idpConfig = await idp(instellingen);
      if (idpConfig.serverMetadata().end_session_endpoint) {
        const parameters: Record<string, string> = {
          post_logout_redirect_uri: `${instellingen.publicUrl}/`,
        };
        if (idToken !== null) parameters.id_token_hint = idToken;
        bestemming = oidc.buildEndSessionUrl(idpConfig, parameters).href;
      }
    } catch (error) {
      request.log.warn({ err: error }, "Uitloggen bij de identity provider overgeslagen");
    }
    return reply.redirect(bestemming, 303);
  });
}
