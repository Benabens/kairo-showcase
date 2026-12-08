"""La fusion explicite des quasi-doublons du catalogue (`dedupe_cleanup.py --apply`) :
elle ne supprime jamais une annonce d'une page carrière identifiée par son numéro."""

from __future__ import annotations

import unittest
from types import SimpleNamespace

import db
import personal

WD = "https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/US-CA-Santa-Clara"


class Catalogue:
    """Le strict nécessaire de PostgREST pour `collapse_fuzzy_duplicates`."""

    def __init__(self, offers: list[dict], tracked: list[str] | None = None) -> None:
        self.offers = offers
        self.tracked = tracked or []
        self.deleted: list[str] = []
        self.read: list[tuple[str, str | None]] = []

    def table(self, name: str) -> Catalogue:
        self._table, self._delete, self._ids = name, False, None
        self.read.append((name, None))
        return self

    def rpc(self, name: str, _params: dict) -> Catalogue:
        # migration 231 : les candidats, sans texte, avec la longueur de la description
        self._table, self._delete, self._ids = f"rpc:{name}", False, None
        return self

    def select(self, columns: str) -> Catalogue:
        self.read[-1] = (self._table, columns)
        return self

    def is_(self, *_a) -> Catalogue:
        return self

    def order(self, *_a) -> Catalogue:
        return self

    def range(self, *_a) -> Catalogue:
        return self

    def update(self, _fields: dict) -> Catalogue:
        return self

    def eq(self, *_a) -> Catalogue:
        return self

    def delete(self) -> Catalogue:
        self._delete = True
        return self

    def in_(self, _column: str, ids: list[str]) -> Catalogue:
        if self._delete:
            self.deleted.extend(ids)
        self._ids = ids
        return self

    def execute(self) -> SimpleNamespace:
        if self._delete:
            return SimpleNamespace(data=[])
        if self._table == personal.VIEW:
            cols = self.read[-1][1].split(",")
            return SimpleNamespace(data=[{k: o.get(k) for k in cols} for o in self.offers])
        if self._table == "rpc:catalogue_fuzzy_candidates":
            light = [
                {**{k: v for k, v in o.items() if k != "description"},
                 "description_len": len(o.get("description") or "")}
                for o in self.offers
            ]
            return SimpleNamespace(data=light)
        if self._table == "opportunity" and self._ids is not None:
            return SimpleNamespace(
                data=[
                    {"id": o["id"], "description": o["description"]}
                    for o in self.offers
                    if o["id"] in self._ids
                ]
            )
        if self._table == "opportunity":
            return SimpleNamespace(data=[{"description": "texte"}])
        return SimpleNamespace(data=[{"opportunity_id": i} for i in self.tracked])


def row(ident: str, source: str, url: str, **over) -> dict:
    return {"id": ident, "title": "Software Engineer Intern", "company": "NVIDIA",
            "location": "Santa Clara, CA", "description": "texte", "score": None,
            "deadline": None, "source": source, "url": url, **over}


class FuzzyCleanupTests(unittest.TestCase):
    def test_deux_annonces_homonymes_d_une_page_carriere_ne_fusionnent_pas(self) -> None:
        base = Catalogue([
            row("a", "ats:workday:nvidia/x", f"{WD}/Software-Engineer-Intern_JR2027251"),
            row("b", "ats:workday:nvidia/x", f"{WD}/Software-Engineer-Intern_JR2027260"),
        ])
        report = db.collapse_fuzzy_duplicates(base, dry_run=False)
        self.assertEqual((report.merged, base.deleted), (0, []))

    def test_une_reprise_fusionne_toujours_avec_une_autre_reprise(self) -> None:
        base = Catalogue([
            row("a", "linkedin", "https://www.linkedin.com/jobs/view/1", description="long texte"),
            row("b", "indeed", "https://fr.indeed.com/viewjob?jk=x", description="court"),
        ])
        report = db.collapse_fuzzy_duplicates(base, dry_run=False)
        self.assertEqual((report.merged, base.deleted), (1, ["b"]))

    def test_la_reprise_part_la_page_carriere_reste(self) -> None:
        """Même si la reprise a le texte le plus long : c'est elle qui est fusionnée."""
        base = Catalogue([
            row("copie", "linkedin", "https://www.linkedin.com/jobs/view/1",
                description="un résumé bien plus long " * 30),
            row("directe", "ats:workday:nvidia/x", f"{WD}/Software-Engineer-Intern_JR2027251"),
        ])
        report = db.collapse_fuzzy_duplicates(base, dry_run=False)
        self.assertEqual((report.merged, base.deleted), (1, ["copie"]))



class WithoutMigration231(Catalogue):
    """La base n'a pas encore la RPC : PostgREST répond PGRST202."""

    def rpc(self, name: str, _params: dict) -> Catalogue:
        raise RuntimeError(f"PGRST202 Could not find the function public.{name}")


class FuzzyCandidatesTests(unittest.TestCase):
    def test_sans_la_migration_le_catalogue_se_lit_sans_ses_textes(self) -> None:
        offers = [
            row("a", "linkedin", "https://www.linkedin.com/jobs/view/1", description="long texte"),
            row("b", "indeed", "https://fr.indeed.com/viewjob?jk=x", description="court"),
            row("seule", "indeed", "https://fr.indeed.com/viewjob?jk=y", title="Autre poste"),
        ]
        base = WithoutMigration231(offers)
        report = db.collapse_fuzzy_duplicates(base, dry_run=True)
        self.assertEqual((report.merged, base.deleted), (1, []))
        view_reads = [cols for table, cols in base.read if table == personal.VIEW]
        self.assertTrue(view_reads and all("description" not in cols for cols in view_reads))
        # Les textes : seulement ceux des offres groupées, jamais celui de l'offre seule.
        self.assertIn(("opportunity", "id,description"), base.read)

    def test_une_autre_erreur_de_la_base_n_est_pas_avalee(self) -> None:
        class Broken(Catalogue):
            def rpc(self, _name: str, _params: dict) -> Catalogue:
                raise RuntimeError("connexion perdue")

        with self.assertRaises(RuntimeError):
            db.collapse_fuzzy_duplicates(Broken([]), dry_run=True)


if __name__ == "__main__":
    unittest.main()
