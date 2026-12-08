"""Nettoyage des quasi-doublons déjà en base (correction qualité #2).

    uv run python dedupe_cleanup.py            # DRY-RUN : montre ce qui fusionnerait
    uv run python dedupe_cleanup.py --apply    # exécute réellement la fusion

Regroupe par (titre + société + VILLE normalisés) — deux villes sont deux postes,
jamais fusionnés —, garde la meilleure occurrence (score, description, deadline ;
les offres suivies au kanban ne sont jamais supprimées) et retire les variantes en
apposant une trace des libellés de lieu fusionnés au gagnant.

L'ingestion (`ingest.py`) ne fait qu'un DRY-RUN de cette logique : elle journalise
ce qui fusionnerait, mais SEUL ce script, avec `--apply`, supprime réellement.
"""

from __future__ import annotations

import argparse

import db


def main() -> None:
    ap = argparse.ArgumentParser(description="Fusionne les quasi-doublons en base.")
    ap.add_argument("--apply", action="store_true", help="exécute (sinon dry-run)")
    args = ap.parse_args()

    client = db.get_client()
    report = db.collapse_fuzzy_duplicates(client, dry_run=not args.apply)

    mode = "APPLIQUÉ" if args.apply else "DRY-RUN (aucune écriture)"
    print("=" * 64)
    print(f"Dédoublonnage flou — {mode}")
    print("=" * 64)
    print(f"Groupes avec quasi-doublons : {report.groups}")
    print(f"Variantes {'fusionnées' if args.apply else 'à fusionner'} : {report.merged}")
    if report.kept_tracked:
        print(f"Variantes conservées (suivies au kanban, non supprimées) : {report.kept_tracked}")
    if report.examples:
        print("\nExemples :")
        for e in report.examples:
            print(f"  · {e}")
    if not args.apply and report.merged:
        print("\n→ Relance avec --apply pour exécuter.")


if __name__ == "__main__":
    main()
