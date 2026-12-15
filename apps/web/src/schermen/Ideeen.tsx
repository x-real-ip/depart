import { useEffect, useState } from "react";
import { Bevestiging, INVOER_STIJL, Kaart, KaartKop, Knop, Laden, LegeStaat, Melding, Veld } from "../components/ui.tsx";
import { api, type Idee } from "../lib/api.ts";
import { datumKort } from "../lib/format.ts";

/** Favorieten bovenaan, daarbinnen het nieuwste eerst — zoals de api ze geeft. */
function sorteer(ideeen: Idee[]): Idee[] {
  return [...ideeen].sort(
    (a, b) => Number(b.favoriet) - Number(a.favoriet) || b.toegevoegd.localeCompare(a.toegevoegd),
  );
}

/** Het domein van een link, zonder www: wat je ziet als er geen eigen naam is. */
function domein(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Ziet dit eruit als een link waar een pagina achter kan zitten? */
function lijktOpLink(waarde: string): boolean {
  if (waarde === "" || /\s/.test(waarde)) return false;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(waarde) ? waarde : `https://${waarde}`);
    return (url.protocol === "http:" || url.protocol === "https:") && /\.[a-z]{2,}$/i.test(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Haalt de titel van de pagina op zodra er een link staat — kort na het
 * plakken of typen. Geeft de titel alleen voor de link die er nu staat.
 */
function usePaginaTitel(link: string): { titel: string | null; bezig: boolean; gezocht: boolean } {
  const schoon = link.trim();
  const [uitkomst, setUitkomst] = useState<{ link: string; titel: string | null } | null>(null);

  useEffect(() => {
    if (!lijktOpLink(schoon)) return;
    let actueel = true;
    const wacht = setTimeout(() => {
      api.ideeen
        .titel(schoon)
        .then((antwoord) => actueel && setUitkomst({ link: schoon, titel: antwoord.titel }))
        .catch(() => actueel && setUitkomst({ link: schoon, titel: null }));
    }, 350);
    return () => {
      actueel = false;
      clearTimeout(wacht);
    };
  }, [schoon]);

  const geldig = lijktOpLink(schoon);
  const voorDezeLink = uitkomst !== null && uitkomst.link === schoon;
  return {
    titel: voorDezeLink ? uitkomst.titel : null,
    bezig: geldig && !voorDezeLink,
    gezocht: geldig && voorDezeLink,
  };
}

/**
 * Onder het naamveld: de titel van de pagina, met één klik over te nemen.
 * Verdwijnt zodra de naam al gelijk is aan de titel.
 */
function TitelVoorstel({ link, naam, onNeem }: { link: string; naam: string; onNeem: (titel: string) => void }) {
  const { titel, bezig, gezocht } = usePaginaTitel(link);
  if (bezig) {
    return <p className="text-xs text-slate">Titel van de pagina ophalen…</p>;
  }
  if (!gezocht) return null;
  if (titel === null) {
    return <p className="text-xs text-slate">Geen titel gevonden op deze pagina.</p>;
  }
  if (titel === naam.trim()) return null;
  return (
    <div className="flex items-center gap-2 rounded-xl bg-canvas px-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="label-mono text-slate">Titel van de pagina</p>
        <p className="break-words text-sm text-ink">{titel}</p>
      </div>
      <button
        type="button"
        onClick={() => onNeem(titel)}
        className="shrink-0 rounded-lg bg-navy px-3 py-1.5 text-xs font-semibold text-white hover:bg-navy-deep"
      >
        Overnemen
      </button>
    </div>
  );
}

/**
 * Vakantie-ideeën: een verlanglijst van links naar plekken waar je misschien
 * heen wilt — een camping, een vakantiehuis, een artikel. Los van een reis,
 * dus ook bruikbaar voordat er een reis is. Bij een nieuwe link haalt de api
 * alleen de titel van de pagina op, als voorstel voor de naam.
 */
export function Ideeen() {
  const [ideeen, setIdeeen] = useState<Idee[] | null>(null);
  const [fout, setFout] = useState<string | null>(null);
  const [bezig, setBezig] = useState(false);
  const [url, setUrl] = useState("");
  const [naam, setNaam] = useState("");
  const [notitie, setNotitie] = useState("");
  const [alleenFavorieten, setAlleenFavorieten] = useState(false);

  useEffect(() => {
    let actueel = true;
    api.ideeen
      .lijst()
      .then((resultaat) => {
        if (actueel) setIdeeen(resultaat);
      })
      .catch((error: Error) => {
        if (actueel) setFout(error.message);
      });
    return () => {
      actueel = false;
    };
  }, []);

  async function metFout(werk: () => Promise<void>): Promise<boolean> {
    setBezig(true);
    setFout(null);
    try {
      await werk();
      return true;
    } catch (error) {
      setFout((error as Error).message);
      return false;
    } finally {
      setBezig(false);
    }
  }

  function vervang(idee: Idee): void {
    setIdeeen((huidig) => sorteer((huidig ?? []).map((i) => (i.id === idee.id ? idee : i))));
  }

  if (ideeen === null) {
    return fout !== null ? <Melding tekst={fout} /> : <Laden tekst="Ideeën ophalen" />;
  }

  const aantalFavorieten = ideeen.filter((idee) => idee.favoriet).length;
  // Haal je de laatste favoriet weg, dan valt het filter vanzelf weg.
  const zichtbaar = alleenFavorieten && aantalFavorieten > 0 ? ideeen.filter((idee) => idee.favoriet) : ideeen;

  return (
    // Op een telefoon eerst de lijst, het formulier eronder; op een groot scherm
    // staat het formulier links.
    <div className="flex flex-col gap-4 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] lg:items-start lg:gap-6">
      <Kaart className="order-2 lg:order-1">
        <KaartKop>Idee toevoegen</KaartKop>
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void metFout(async () => {
              const nieuw = await api.ideeen.voegToe({
                url: url.trim(),
                naam: naam.trim() || null,
                notitie: notitie.trim() || null,
              });
              setIdeeen(sorteer([nieuw, ...(ideeen ?? [])]));
              setUrl("");
              setNaam("");
              setNotitie("");
            });
          }}
        >
          <Veld label="Link" verplicht ingevuld={url.trim() !== ""}>
            <input
              className={INVOER_STIJL}
              inputMode="url"
              autoComplete="off"
              placeholder="https://www.camping.nl/..."
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
          </Veld>
          <Veld label="Naam" hint="Leeg laten mag: dan zie je de website.">
            <input
              className={INVOER_STIJL}
              placeholder="Camping aan het meer"
              value={naam}
              onChange={(event) => setNaam(event.target.value)}
            />
          </Veld>
          <TitelVoorstel link={url} naam={naam} onNeem={setNaam} />
          <Veld label="Notitie">
            <textarea
              className={`${INVOER_STIJL} min-h-20 resize-y`}
              placeholder="Zwembad, honden welkom, ± €40 per nacht"
              value={notitie}
              onChange={(event) => setNotitie(event.target.value)}
            />
          </Veld>
          <Knop type="submit" soort="primair" breed disabled={bezig || url.trim() === ""}>
            Idee toevoegen
          </Knop>
        </form>
      </Kaart>

      <Kaart className="order-1 lg:order-2">
        <KaartKop
          extra={
            aantalFavorieten > 0 ? (
              <button
                type="button"
                onClick={() => setAlleenFavorieten(!alleenFavorieten)}
                aria-pressed={alleenFavorieten && aantalFavorieten > 0}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${
                  alleenFavorieten && aantalFavorieten > 0 ? "bg-amber text-navy" : "text-slate hover:text-ink"
                }`}
              >
                ★ Alleen favorieten
              </button>
            ) : undefined
          }
        >
          Vakantie-ideeën ({ideeen.length})
        </KaartKop>

        {fout !== null && (
          <div className="mb-3">
            <Melding tekst={fout} onSluit={() => setFout(null)} />
          </div>
        )}

        {ideeen.length === 0 ? (
          <LegeStaat
            titel="Nog geen ideeën"
            uitnodiging="Zie je een mooie camping of vakantieplek? Plak de link hier, dan heb je ze straks allemaal bij elkaar."
          />
        ) : (
          <ul className="divide-y divide-slate/12">
            {zichtbaar.map((idee) => (
              <IdeeRegel
                key={idee.id}
                idee={idee}
                bezig={bezig}
                onWijzig={(velden) =>
                  metFout(async () => vervang(await api.ideeen.werkBij(idee.id, velden)))
                }
                onVerwijder={() =>
                  void metFout(async () => {
                    await api.ideeen.verwijder(idee.id);
                    setIdeeen((huidig) => (huidig ?? []).filter((i) => i.id !== idee.id));
                  })
                }
              />
            ))}
          </ul>
        )}
      </Kaart>
    </div>
  );
}

function IdeeRegel({
  idee,
  bezig,
  onWijzig,
  onVerwijder,
}: {
  idee: Idee;
  bezig: boolean;
  onWijzig: (velden: { url?: string; naam?: string | null; notitie?: string | null; favoriet?: boolean }) => Promise<boolean>;
  onVerwijder: () => void;
}) {
  const [bewerkt, setBewerkt] = useState(false);
  const [vraagVerwijderen, setVraagVerwijderen] = useState(false);
  const [url, setUrl] = useState(idee.url);
  const [naam, setNaam] = useState(idee.naam ?? "");
  const [notitie, setNotitie] = useState(idee.notitie ?? "");
  const titel = idee.naam ?? domein(idee.url);

  if (bewerkt) {
    return (
      <li className="space-y-2 py-3">
        <Veld label="Link" verplicht ingevuld={url.trim() !== ""}>
          <input className={INVOER_STIJL} inputMode="url" value={url} onChange={(event) => setUrl(event.target.value)} />
        </Veld>
        <Veld label="Naam">
          <input className={INVOER_STIJL} value={naam} onChange={(event) => setNaam(event.target.value)} />
        </Veld>
        <TitelVoorstel link={url} naam={naam} onNeem={setNaam} />
        <Veld label="Notitie">
          <textarea
            className={`${INVOER_STIJL} min-h-20 resize-y`}
            value={notitie}
            onChange={(event) => setNotitie(event.target.value)}
          />
        </Veld>
        <div className="flex gap-2">
          <Knop
            soort="primair"
            disabled={bezig || url.trim() === ""}
            onClick={() =>
              void onWijzig({ url: url.trim(), naam: naam.trim() || null, notitie: notitie.trim() || null }).then(
                (gelukt) => gelukt && setBewerkt(false),
              )
            }
          >
            Opslaan
          </Knop>
          <Knop
            soort="stil"
            onClick={() => {
              setUrl(idee.url);
              setNaam(idee.naam ?? "");
              setNotitie(idee.notitie ?? "");
              setBewerkt(false);
            }}
          >
            Annuleren
          </Knop>
        </div>
      </li>
    );
  }

  return (
    <li className="py-3">
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={() => void onWijzig({ favoriet: !idee.favoriet })}
          disabled={bezig}
          aria-pressed={idee.favoriet}
          aria-label={idee.favoriet ? `${titel} is favoriet` : `${titel} favoriet maken`}
          title={idee.favoriet ? "Favoriet — tik om weg te halen" : "Favoriet maken"}
          className={`shrink-0 rounded-lg px-1.5 text-xl leading-7 ${
            idee.favoriet ? "text-amber" : "text-slate/40 hover:text-amber"
          }`}
        >
          <span aria-hidden="true">{idee.favoriet ? "★" : "☆"}</span>
        </button>
        <div className="min-w-0 flex-1">
          <a
            href={idee.url}
            target="_blank"
            rel="noopener noreferrer"
            className="block break-words font-semibold text-navy underline decoration-navy/25 underline-offset-2 hover:decoration-navy"
          >
            {titel}
            <span aria-hidden="true" className="ml-1 text-xs text-slate">
              ↗
            </span>
          </a>
          <p className="label-mono break-all text-slate">
            {domein(idee.url)} · {datumKort(new Date(idee.toegevoegd).toLocaleDateString("sv-SE"))}
          </p>
          {idee.notitie !== null && (
            <p className="mt-1 whitespace-pre-line break-words text-sm text-ink">{idee.notitie}</p>
          )}
        </div>
        <div className="flex shrink-0 gap-1">
          <button
            type="button"
            onClick={() => setBewerkt(true)}
            aria-label={`${titel} bewerken`}
            className="rounded-lg px-2 py-1 text-xs text-slate hover:bg-canvas hover:text-ink"
          >
            Bewerk
          </button>
          <button
            type="button"
            onClick={() => setVraagVerwijderen(true)}
            aria-label={`${titel} verwijderen`}
            className="rounded-lg px-2 py-1 text-xs text-slate hover:bg-alert/8 hover:text-alert"
          >
            Weg
          </button>
        </div>
      </div>
      {vraagVerwijderen && (
        <div className="mt-2">
          <Bevestiging
            vraag={`${titel} verwijderen?`}
            bevestigLabel="Verwijderen"
            onBevestig={() => {
              setVraagVerwijderen(false);
              onVerwijder();
            }}
            onAnnuleer={() => setVraagVerwijderen(false)}
          />
        </div>
      )}
    </li>
  );
}
