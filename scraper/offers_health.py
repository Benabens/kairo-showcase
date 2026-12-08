"""Offres mortes : la passe quotidienne qui ferme les annonces retirées (migration 125).

Test réel du 17/10/2026 (#32, #39) : Pinely, Flow Traders, IMC restaient en tête de l'Inbox
à 86-88 alors que leurs annonces étaient retirées. Deux passes, après l'ingestion du scan :

    uv run python offers_health.py boards [--listing output/opportunities_x.listing.json]
    uv run python offers_health.py head   [--per-account 60] [--limit 300]
    uv run python offers_health.py check  --offer <id>        # une offre, à la demande
    (--dry-run : rien n'est écrit, le rapport dit ce qui le serait)

- `boards` : chaque board du scan a listé TOUTES ses annonces ouvertes (`run.py` →
  `*.listing.json`). Une annonce du catalogue absente d'une liste complète (Greenhouse,
  Lever, Ashby) est expirée ; d'une liste partielle (connecteur) ou d'une liste vidée d'un
  coup, elle est vérifiée une par une (au plus `--verify` par board et par nuit). Une
  annonce expirée pour absence qui revient dans la liste est rouverte.
- `head` : les offres en tête de l'Inbox de chaque compte et sa file « À envoyer »
  (`kairo_offer_health_head`) sont interrogées une à une (`liveness.check_offer`). Une
  reprise LinkedIn / Indeed n'est jamais lue : sa copie directe en décide, sinon son âge —
  sauf pour une entreprise cible d'un compte (migration 175) dont Kairo ne lit aucune page
  carrière (Goldman Sachs, Citadel…) : là, l'âge seul ne prouve rien, l'offre reste ouverte
  et la fiche dit de la vérifier sur l'annonce ; fermée pour ce seul motif, elle est rouverte.

Une offre expirée n'est jamais supprimée : elle garde sa raison (`expired_reason`) et ce qui
a été vu (`expired_evidence`) ; elle sort de l'Inbox et de la file « À envoyer ». Mêmes
règles de politesse que la collecte (`PoliteHttp` par `public_client()` : une adresse du
catalogue peut venir d'un compte). Rien n'est jamais conclu d'un défi anti-robot ou d'une
panne : le verdict reste « inconnu ».
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections import Counter
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from typing import Any

from dedupe import direct_posting
from liveness import Verdict, check_offer, is_aggregator
from scoring import ranking, top_firms
from scoring.geo import city_keys
from sources.ats import Listing
from sources.boards import posting_id_of
from sources.boards.core import BoardTarget

ROOT = Path(__file__).resolve().parent
OUTPUT_DIR = ROOT / "output"

# Une reprise d'agrégateur sans annonce directe, publiée il y a plus que ça : présumée
# retirée (LinkedIn et Indeed ferment une annonce non renouvelée en 30 jours ; on double).
AGGREGATOR_MAX_AGE_DAYS = 60
# Une liste complète vide pour un board qui avait au moins ça d'annonces ouvertes : on ne la
# croit pas sur parole (panne ou changement d'API), on vérifie une par une.
EMPTIED_BOARD_MIN = 3
VERIFY_PER_BOARD = 25
HEAD_PER_ACCOUNT = 60
HEAD_LIMIT = 300
_PLATFORMS = {
    "greenhouse": "Greenhouse", "lever": "Lever", "ashby": "Ashby", "workday": "Workday",
    "eightfold": "Eightfold", "linkedin": "LinkedIn", "indeed": "Indeed",
}


@dataclass
class BoardPlan:
    expire: list[dict[str, str]] = field(default_factory=list)  # {id, reason, evidence}
    verify: list[dict[str, Any]] = field(default_factory=list)  # lignes du catalogue
    reopen: list[str] = field(default_factory=list)


def _provider(source: str) -> str:
    parts = source.split(":")
    return parts[1] if len(parts) > 2 and parts[0] == "ats" else parts[0]


def _key(url: str, provider: str) -> str:
    """Une annonce se reconnaît à son identifiant chez la plateforme (une adresse change
    d'hôte : boards → job-boards.greenhouse.io), sinon à son adresse."""
    return posting_id_of(url, provider) or (url or "").strip().rstrip("/").lower()


def board_plan(source: str, listing: Listing, offers: list[dict], *, scanned: date) -> BoardPlan:
    """Ce que dit la liste d'un board des annonces que le catalogue lui connaît."""
    provider = _provider(source)
    listed = {_key(url, provider) for url in listing.urls}
    plan = BoardPlan()
    still_open = [row for row in offers if not row.get("expired_at")]
    absent = [row for row in still_open if _key(row.get("url") or "", provider) not in listed]
    emptied = not listed and len(still_open) >= EMPTIED_BOARD_MIN
    if listing.complete and not emptied:
        platform = _PLATFORMS.get(provider, provider)
        evidence = f"absente de la liste du board ({platform}) au scan du {scanned:%d/%m}"
        plan.expire = [
            {"id": row["id"], "reason": "absent_from_board", "evidence": evidence}
            for row in absent
        ]
    else:
        plan.verify = absent
    plan.reopen = [
        row["id"]
        for row in offers
        if row.get("expired_reason") == "absent_from_board"
        and _key(row.get("url") or "", provider) in listed
    ]
    return plan


def _day(value: Any) -> date | None:
    if not value:
        return None
    try:
        return date.fromisoformat(str(value)[:10])
    except ValueError:
        return None


@dataclass(frozen=True)
class Unread:
    """Les entreprises cibles des comptes (migration 175) dont Kairo ne lit AUCUNE page
    carrière : ni au registre sous l'un de leurs noms, ni sous un nom que le catalogue leur
    écrit. Une reprise d'agrégateur de l'une d'elles n'est jamais présumée retirée par son âge :
    rien ne peut le vérifier. Noms exacts seulement (`top_firms.name_key`), jamais la
    ressemblance."""

    keys: frozenset[str] = frozenset()

    @classmethod
    def of(
        cls, catalogue: top_firms.Catalogue, targets: list[dict], boards: Any
    ) -> Unread:
        """`targets` : `kairo_target_names` (une liste de noms par entreprise) ; `boards` :
        les sources directes actives du registre. Une firme que le catalogue dit lue en partie
        (`partial` : Morgan Stanley, dont le campus n'est pas lu) compte comme non lue."""
        read = top_firms.keys_of(catalogue, [board.name for board in boards])
        out: set[str] = set()
        for row in targets:
            names = [str(n) for n in row.get("names") or []]
            keys = top_firms.keys_of(catalogue, names)
            partial = any(firm.partial for firm in {catalogue.firm_of(n) for n in names} - {None})
            if partial or not keys & read:
                out |= keys
        return cls(frozenset(out))

    def covers(self, company: str | None) -> bool:
        return top_firms.name_key(company) in self.keys


def load_unread(client: Any, boards: Any) -> Unread:
    """Les entreprises cibles non lues, d'après la base ; sans la migration 175 : aucune (la
    règle de l'âge reste entière)."""
    try:
        rows = client.rpc("kairo_target_names", {}).execute().data or []
    except Exception as exc:  # noqa: BLE001 — APIError de postgrest
        if ranking.function_missing(exc):
            return Unread()
        raise
    return Unread.of(top_firms.load(), rows, boards)


def aggregator_verdict(
    row: dict,
    direct: list[dict],
    *,
    today: date,
    max_age: int = AGGREGATOR_MAX_AGE_DAYS,
    unread: Unread | None = None,
) -> Verdict:
    """Une reprise LinkedIn / Indeed : jamais lue. Sa copie directe (annonce d'une page
    carrière tenue pour la même) en décide ; sans copie, son âge — la plus récente de sa
    date de publication et de sa première vue. Pour une entreprise cible sans page carrière
    lue (`unread`), l'âge ne décide de rien : « inconnu », à vérifier sur l'annonce."""
    for copy in direct:
        if copy.get("expired_at"):
            return Verdict("expired", "copy_of_expired", "copie d'une annonce retirée")
    if direct:
        return Verdict("open")
    seen = [d for d in (_day(row.get("posted_at")), _day(row.get("scraped_at"))) if d]
    if not seen:
        return Verdict("unknown", evidence="reprise d'agrégateur sans date")
    age = (today - max(seen)).days
    if age > max_age:
        platform = _PLATFORMS.get(_provider(row.get("source") or ""), "d'agrégateur")
        if unread is not None and unread.covers(row.get("company")):
            return Verdict(
                "unknown",
                evidence=(
                    f"reprise {platform} datée d'il y a {age} jours, entreprise cible sans page "
                    "carrière lue : à vérifier sur l'annonce"
                ),
            )
        return Verdict(
            "expired",
            "aggregator_age",
            f"reprise {platform} sans annonce directe, datée d'il y a {age} jours",
        )
    return Verdict("open")


_COMPLETE_BOARD_PROVIDERS = frozenset({"greenhouse", "lever", "ashby", "amazon"})


def board_absence_verdict(
    row: dict,
    target: BoardTarget,
    listed: list[dict],
    *,
    complete: bool,
    partial: bool = False,
) -> Verdict:
    """Preuve de retrait d'une reprise : le board entier de l'employeur est lu et aucune
    annonce au même intitulé ET au même lieu n'y figure. Une couverture partielle ne conclut
    jamais. L'égalité est déterministe (titre normalisé, villes exactes), sans fuzzy."""
    if partial or not complete:
        return Verdict("unknown", evidence="board employeur partiel : absence non concluante")
    title = " ".join(str(row.get("title") or "").casefold().split())
    places = set(city_keys(str(row.get("location") or "")))
    if not title or not places:
        return Verdict("unknown", evidence="titre ou lieu insuffisant pour comparer au board")
    for item in listed:
        other_title = " ".join(str(item.get("title") or "").casefold().split())
        if other_title == title and places & set(city_keys(str(item.get("location") or ""))):
            return Verdict("open")
    return Verdict(
        "expired",
        "absent_from_employer_board",
        f"absente du board complet de {target.name} au même titre et lieu",
    )


def _target_for_row(row: dict, targets: dict[str, BoardTarget]) -> BoardTarget | None:
    key = top_firms.name_key(row.get("company"))
    catalogue = top_firms.load()
    firm = catalogue.firm_of(row.get("company"))
    return next(
        (
            target
            for target in targets.values()
            if top_firms.name_key(target.name) == key
            or (firm is not None and catalogue.firm_of(target.name) == firm)
        ),
        None,
    )


def _board_absence(
    client: Any,
    row: dict,
    targets: dict[str, BoardTarget],
    listings: dict[str, Listing],
) -> Verdict | None:
    target = _target_for_row(row, targets)
    listing = listings.get(target.source) if target is not None else None
    if (
        target is None
        or target.provider not in _COMPLETE_BOARD_PROVIDERS
        or listing is None
        or not listing.complete
        or not listing.urls
    ):
        return None
    firm = top_firms.load().firm_of(row.get("company"))
    partial = bool(firm and firm.partial)
    listed = (
        client.table("opportunity")
        .select("title,location,url")
        .eq("source", target.source)
        .is_("expired_at", "null")
        .execute()
        .data
    ) or []
    keys = {_key(url, target.provider) for url in listing.urls}
    listed = [r for r in listed if _key(r.get("url") or "", target.provider) in keys]
    if not listed:
        return None
    return board_absence_verdict(row, target, listed, complete=True, partial=partial)


# --------------------------------------------------------------------------- #
# Passes (service_role)
# --------------------------------------------------------------------------- #
def _catalogue_rows(client: Any, source: str) -> list[dict]:
    rows: list[dict] = []
    page = 0
    while True:
        batch = (
            client.table("opportunity")
            .select("id,url,source,expired_at,expired_reason")
            .eq("source", source)
            .is_("added_by", "null")
            .order("id")
            .range(page * 1000, page * 1000 + 999)
            .execute()
            .data
        ) or []
        rows.extend(batch)
        if len(batch) < 1000:
            return rows
        page += 1


def _expire(client: Any, items: list[dict], dry_run: bool) -> int:
    if not items or dry_run:
        return len(items)
    done = 0
    for start in range(0, len(items), 200):
        found = client.rpc("kairo_offer_expire", {"p_items": items[start : start + 200]}).execute()
        done += int(found.data or 0)
    return done


def _rpc_ids(client: Any, name: str, ids: list[str], dry_run: bool) -> int:
    if not ids or dry_run:
        return len(ids)
    return int(client.rpc(name, {"p_ids": ids}).execute().data or 0)


def _expiry_item(row: dict, verdict: Verdict) -> dict[str, str]:
    return {"id": row["id"], "reason": verdict.reason or "", "evidence": verdict.evidence}


def latest_listing() -> Path | None:
    found = sorted(OUTPUT_DIR.glob("opportunities_*.listing.json"))
    return found[-1] if found else None


def current_listings(path: Path | None = None, *, today: date | None = None) -> dict[str, Listing]:
    path = path or latest_listing()
    if path is None or not path.exists():
        return {}
    doc = json.loads(path.read_text(encoding="utf-8"))
    if _day(doc.get("scanned_at")) != (today or date.today()):
        return {}
    return {
        source: Listing(bool(raw.get("complete")), tuple(raw.get("urls") or ()))
        for source, raw in (doc.get("boards") or {}).items()
    }


def run_boards(
    client: Any,
    http: Any,
    listing_doc: dict,
    targets: dict[str, BoardTarget],
    *,
    verify_per_board: int = VERIFY_PER_BOARD,
    dry_run: bool = False,
) -> Counter:
    scanned = _day(listing_doc.get("scanned_at")) or date.today()
    report: Counter = Counter()
    for source, raw in (listing_doc.get("boards") or {}).items():
        listing = Listing(bool(raw.get("complete")), tuple(raw.get("urls") or ()))
        plan = board_plan(source, listing, _catalogue_rows(client, source), scanned=scanned)
        expire = list(plan.expire)
        checked: list[str] = []
        for row in plan.verify[:verify_per_board]:
            verdict = check_offer(http, row["url"], source=source, target=targets.get(source))
            report[f"vérifiées:{verdict.state}"] += 1
            if verdict.state == "expired":
                expire.append(_expiry_item(row, verdict))
            else:
                checked.append(row["id"])
        report["à vérifier plus tard"] += max(0, len(plan.verify) - verify_per_board)
        report["expirées (absentes du board)"] += sum(
            1 for item in expire if item["reason"] == "absent_from_board"
        )
        report["lignes expirées (avec copies)"] += _expire(client, expire, dry_run)
        report["rouvertes"] += _rpc_ids(client, "kairo_offer_reopen", plan.reopen, dry_run)
        _rpc_ids(client, "kairo_offer_checked", checked, dry_run)
        if expire or plan.reopen:
            print(f"  {source:<48} expirées={len(expire):>4} rouvertes={len(plan.reopen):>3}"
                  + (f" à vérifier={len(plan.verify)}" if plan.verify else ""))
    return report


def _direct_copies(client: Any, row: dict) -> list[dict]:
    """Les annonces directes (`dedupe.direct_posting`) tenues pour la même que cette reprise
    (091 : `duplicate_of`, dans un sens ou dans l'autre)."""
    ids = [row["duplicate_of"]] if row.get("duplicate_of") else []
    columns = "id,source,url,expired_at"
    found = (
        client.table("opportunity").select(columns).eq("duplicate_of", row["id"]).execute().data
    ) or []
    if ids:
        found += (client.table("opportunity").select(columns).in_("id", ids).execute().data) or []
    return [c for c in found if direct_posting(c.get("source"), c.get("url"))]


def _verdict(
    client: Any, http: Any, row: dict, targets: dict[str, BoardTarget], *, today: date,
    max_age: int, unread: Unread | None = None, listings: dict[str, Listing] | None = None,
) -> Verdict:
    """Le verdict d'une offre : une reprise d'agrégateur n'est jamais lue (sa copie directe ou
    son âge), toute autre annonce est interrogée (`liveness.check_offer`)."""
    source = row.get("source") or ""
    if is_aggregator(row.get("url"), source):
        direct = _direct_copies(client, row)
        if not direct:
            absent = _board_absence(client, row, targets, listings or {})
            if absent is not None and absent.state != "unknown":
                return absent
        return aggregator_verdict(row, direct, today=today, max_age=max_age, unread=unread)
    return check_offer(http, row.get("url") or "", source=source, target=targets.get(source))


def aged_out_targets(client: Any, unread: Unread) -> list[str]:
    """Les offres fermées pour leur seul âge (`aggregator_age`) d'une entreprise cible sans page
    carrière lue : elles reviennent (aucune preuve de retrait)."""
    if not unread.keys:
        return []
    rows: list[dict] = []
    page = 0
    while True:
        batch = (
            client.table("opportunity")
            .select("id,company")
            .eq("expired_reason", "aggregator_age")
            .is_("added_by", "null")
            .order("id")
            .range(page * 1000, page * 1000 + 999)
            .execute()
            .data
        ) or []
        rows.extend(batch)
        if len(batch) < 1000:
            break
        page += 1
    return [row["id"] for row in rows if unread.covers(row.get("company"))]


def _shown(row: dict) -> str:
    """Ce que le journal (public dans la CI) dit d'une offre : l'annonce du catalogue par son
    nom, une offre ajoutée par un compte par son seul identifiant."""
    if row.get("added_by"):
        return f"offre privée {str(row.get('id'))[:8]}"
    return f"{row.get('company')} — {row.get('title')}"


def run_head(
    client: Any,
    http: Any,
    targets: dict[str, BoardTarget],
    *,
    per_account: int = HEAD_PER_ACCOUNT,
    limit: int = HEAD_LIMIT,
    today: date | None = None,
    max_age: int = AGGREGATOR_MAX_AGE_DAYS,
    dry_run: bool = False,
    listings: dict[str, Listing] | None = None,
) -> Counter:
    today = today or date.today()
    # Une date limite de candidature passée est une preuve plus forte que la disponibilité
    # technique de la page : elle ne doit plus rester dans la file « à candidater ».
    try:
        past = int(
            client.rpc(
                "kairo_offer_expire_deadlines", {"p_today": today.isoformat(), "p_dry": dry_run}
            ).execute().data
            or 0
        )
    except Exception as exc:  # noqa: BLE001 — PostgREST porte son code sous plusieurs formes
        if "PGRST202" not in f"{getattr(exc, 'code', '')} {exc}":
            raise
        past = 0  # migration 213 absente : compatibilité pendant le déploiement
    report: Counter = Counter()
    report["deadlines dépassées"] = past
    unread = load_unread(client, targets.values())
    report["rouvertes (entreprise cible)"] = _rpc_ids(
        client, "kairo_offer_reopen", aged_out_targets(client, unread), dry_run
    )
    rows = client.rpc("kairo_offer_health_head", {"p_per_account": per_account}).execute().data
    expire: list[dict] = []
    checked: list[str] = []
    for row in (rows or [])[:limit]:
        verdict = _verdict(
            client, http, row, targets, today=today, max_age=max_age, unread=unread,
            listings=listings,
        )
        report[verdict.state] += 1
        if verdict.state == "expired":
            expire.append(_expiry_item(row, verdict))
            print(f"  ✗ {_shown(row)} : {verdict.evidence}")
        else:
            checked.append(row["id"])
            if verdict.state == "unknown":
                print(f"  ? {_shown(row)} : {verdict.evidence}")
    report["lignes expirées (avec copies)"] = _expire(client, expire, dry_run)
    _rpc_ids(client, "kairo_offer_checked", checked, dry_run)
    return report


def run_check(client: Any, http: Any, offer_id: str, targets: dict[str, BoardTarget],
              *, max_age: int = AGGREGATOR_MAX_AGE_DAYS, dry_run: bool = False,
              listings: dict[str, Listing] | None = None) -> Verdict:
    found = (
        client.table("opportunity").select("id,url,source,company,title,posted_at,scraped_at,"
                                           "duplicate_of,added_by,expired_at")
        .eq("id", offer_id).execute().data
    ) or []
    if not found:
        raise SystemExit(f"offre introuvable : {offer_id}")
    row = found[0]
    if row.get("expired_at"):
        return Verdict("expired", evidence="déjà expirée")
    unread = load_unread(client, targets.values())
    verdict = _verdict(
        client, http, row, targets, today=date.today(), max_age=max_age, unread=unread,
        listings=listings,
    )
    if verdict.state == "expired":
        _expire(client, [_expiry_item(row, verdict)], dry_run)
    elif verdict.state == "open":
        _rpc_ids(client, "kairo_offer_checked", [row["id"]], dry_run)
    return verdict


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Ferme les offres dont l'annonce est retirée.")
    ap.add_argument("pass_", choices=["boards", "head", "check"], metavar="boards|head|check")
    ap.add_argument("--listing", type=Path, help="fichier *.listing.json (défaut : le dernier)")
    ap.add_argument("--per-account", type=int, default=HEAD_PER_ACCOUNT)
    ap.add_argument("--limit", type=int, default=HEAD_LIMIT)
    ap.add_argument("--verify", type=int, default=VERIFY_PER_BOARD)
    ap.add_argument(
        "--aggregator-days", type=int,
        default=int(os.environ.get("KAIRO_AGGREGATOR_MAX_AGE_DAYS") or AGGREGATOR_MAX_AGE_DAYS),
        help="âge au-delà duquel une reprise LinkedIn / Indeed sans annonce directe est expirée",
    )
    ap.add_argument("--offer", help="identifiant d'une offre (passe check)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    import db  # import tardif : les tests n'ont ni clé ni réseau
    from sources import registry
    from sources.boards.http import public_client

    client = db.get_client()
    try:  # sans la migration 125, rien à écrire : la passe se saute, le scan reste vert
        client.table("opportunity").select("expired_at").limit(1).execute()
    except Exception as exc:  # noqa: BLE001 — colonne absente (42703) ou base injoignable
        print(f"Offres mortes : passe sautée (migration 125 absente ?) — {str(exc)[:160]}")
        return 0
    targets = {t.source: t for t in registry.targets(client)}
    started = datetime.now()
    with public_client() as http:
        if args.pass_ == "boards":
            path = args.listing or latest_listing()
            if path is None or not path.exists():
                print("Aucune liste de boards (run.py n'a pas tourné) : rien à faire.")
                return 0
            print(f"Offres mortes — boards du scan ({path.name})")
            report = run_boards(client, http, json.loads(path.read_text(encoding="utf-8")),
                                targets, verify_per_board=args.verify, dry_run=args.dry_run)
        elif args.pass_ == "head":
            print(f"Offres mortes — tête de l'Inbox et file « À envoyer » "
                  f"({args.per_account} par compte)")
            report = run_head(client, http, targets, per_account=args.per_account,
                              limit=args.limit, max_age=args.aggregator_days,
                              dry_run=args.dry_run, listings=current_listings())
        else:
            if not args.offer:
                ap.error("--offer est requis pour la passe check")
            verdict = run_check(client, http, args.offer, targets, max_age=args.aggregator_days,
                                dry_run=args.dry_run, listings=current_listings())
            print(f"{args.offer} : {verdict.state} {verdict.reason or ''} {verdict.evidence}")
            return 0
    took = (datetime.now() - started).total_seconds()
    suffix = " (dry-run : rien d'écrit)" if args.dry_run else ""
    print("Bilan : " + " · ".join(f"{k}={v}" for k, v in sorted(report.items()))
          + f" — {took:.0f}s{suffix}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
