import { z } from "zod";
import { defineTool } from "../../core/capability.js";
import { KairoError } from "../../core/errors.js";
import { type QueueItem, queueExtra, readQueue } from "../../kairo/file.js";
import { summaryLine } from "../../kairo/format.js";
import { KIND_VALUES, resolveKind } from "../../kairo/labels.js";
import { PAS_ENCORE } from "../../kairo/lecture.js";
import { opportunitySummary, PAYS_DESCRIPTION, queueFields } from "../../kairo/schemas.js";

const item = opportunitySummary.extend(queueFields.shape);

export default defineTool({
  name: "inbox",
  title: "Inbox (prochaines offres à candidater)",
  description:
    "La file des prochaines offres à candidater du compte : toutes les offres vivantes sans candidature, triées par note, " +
    "y compris chez les firmes où la personne a déjà postulé (marquées, jamais masquées). Chaque offre dit l'adresse directe " +
    "du formulaire, la plateforme, « compte requis », les candidatures déjà parties dans la firme et, seulement s'il y en a " +
    "une avec sa phrase source, la règle de la firme (interdit, limite atteinte, attendre jusqu'au …). Paginé par curseur.",
  input: z.object({
    limite: z.number().int().min(1).max(100).optional().describe("Offres par page (défaut 20, max 100)."),
    curseur: z
      .string()
      .max(200)
      .optional()
      .describe("`curseur_suivant` rendu par l'appel précédent, tel quel ; absent : la première page."),
    type: z
      .string()
      .optional()
      .describe(`Filtre par type d'offre (FR ou EN) : ${KIND_VALUES.join(", ")}, ou leurs noms français.`),
    pays: z.string().optional().describe(PAYS_DESCRIPTION),
    entreprise: z
      .string()
      .max(200)
      .optional()
      .describe("Une firme (nom ou alias explicite : « JPMorgan » trouve « JPMorganChase »), ou un morceau de son nom."),
    score_min: z.number().int().min(0).max(100).optional().describe("Note minimum (défaut 1)."),
    inclure_deja_candidate: z
      .boolean()
      .optional()
      .describe("Défaut true : les offres des firmes où une candidature est déjà partie restent (marquées). false : écartées."),
  }),
  output: z.object({
    disponible: z.boolean(),
    offres: z.array(item),
    total_renvoye: z.number().int(),
    curseur_suivant: z.string().nullable().describe("À repasser en `curseur` pour la page suivante ; null : fin de la file."),
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },

  async run(ctx, input) {
    let kind: string | undefined;
    if (input.type) {
      kind = resolveKind(input.type) ?? undefined;
      if (!kind)
        throw new KairoError(
          "entree_invalide",
          `Type d'offre inconnu : « ${input.type} » (attendu : ${KIND_VALUES.join(", ")}, ou leur nom français).`,
        );
    }
    const page = await readQueue(ctx.db, {
      limite: input.limite ?? 20,
      curseur: input.curseur,
      kind,
      pays: input.pays,
      entreprise: input.entreprise,
      scoreMin: input.score_min ?? 1,
      inclureDejaCandidate: input.inclure_deja_candidate ?? true,
    });
    if (!page.disponible) return { disponible: false, offres: [] as QueueItem[], total_renvoye: 0, curseur_suivant: null };
    return { disponible: true, offres: page.items, total_renvoye: page.items.length, curseur_suivant: page.curseur_suivant };
  },

  render(out) {
    if (!out.disponible) return PAS_ENCORE("La file à candidater");
    if (out.offres.length === 0) return "Aucune offre ne correspond à ces filtres.";
    const lines = out.offres.map((o, i) => `${i + 1}. ${summaryLine(o, queueExtra(o))}`);
    if (out.curseur_suivant) lines.push(`(suite : rappelle \`inbox\` avec curseur = ${out.curseur_suivant})`);
    return lines.join("\n");
  },
});
