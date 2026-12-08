"""Contrat commun à toutes les sources de scraping.

Une source = un fichier dans `scraper/sources/` qui expose une classe héritant
de `Source` et implémentant `fetch() -> list[RawOpportunity]`. Ajouter une
source (hackathons, bourses, crédits API…) = ajouter un fichier, sans toucher
au reste (cf. SPEC.md §5).
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, fields
from typing import Any


@dataclass(slots=True)
class RawOpportunity:
    """Une opportunité brute, telle que remontée par une source.

    Volontairement plat et sans scoring : le scoring et la persistance sont des
    étapes ultérieures. Les champs correspondent aux colonnes du CSV de sortie.
    """

    title: str
    company: str
    location: str
    remote: bool
    url: str
    description: str | None
    salary_min: int | None
    salary_max: int | None
    currency: str | None
    source: str  # 'indeed' | 'linkedin' | 'glassdoor' | 'google' | 'custom:...'
    posted_at: str | None  # date ISO 'YYYY-MM-DD' si connue
    kind: str  # 'internship' | 'job' | 'hackathon' | 'conference' | 'api_credits' | 'program'
    # `deadline` = date limite de CANDIDATURE / inscription uniquement (CFP d'une
    # conférence, clôture d'un programme…). JAMAIS une date d'événement : quand la
    # source ne donne pas de vraie date limite, on laisse None plutôt qu'inventer.
    deadline: str | None = None
    # Fenêtre de l'ÉVÉNEMENT (hackathon, conférence, période de soumission…) —
    # distincte de la deadline, jamais déduite d'elle ni l'inverse. Alimente
    # « Aujourd'hui » (à venir / en cours) et l'archivage du passé (ends_at).
    starts_at: str | None = None
    ends_at: str | None = None

    @classmethod
    def csv_columns(cls) -> list[str]:
        return [f.name for f in fields(cls)]


class Source(ABC):
    """Interface d'une source. `name` sert au compte-rendu ; `errors` collecte
    les incidents (rate-limit, timeout…) sans faire échouer le run."""

    name: str = "source"

    def __init__(self) -> None:
        self.errors: list[str] = []
        self.stats: dict[str, Any] = {}

    @abstractmethod
    def fetch(self) -> list[RawOpportunity]:
        """Retourne toutes les opportunités trouvées par cette source.

        Doit être tolérant à l'échec : une sous-requête qui plante est ajoutée à
        `self.errors` et n'interrompt pas la collecte des autres.
        """
        raise NotImplementedError
