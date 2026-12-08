import { z } from "zod";
import { defineTool } from "../../core/capability.js";
import { KairoError } from "../../core/errors.js";
import { annulationRef, annulationTexte, enregistrer, Journal } from "../../kairo/annulation.js";
import { addActivity, assertWriteAccess, candidatureById, stableUuid, statusBefore, updateStatus } from "../../kairo/ecritures.js";
import { candidatureRef, confirmer, offerLabel, stepLabel, uuidArg } from "./_ecriture.js";
import { ETAPE_DESCRIPTION, etapeCible } from "./_etapes.js";

export default defineTool({
  name: "changer_etape",
  title: "Changer l'étape d'une candidature",
  description:
    "Déplace une candidature du Pipeline vers une autre étape (Repéré, Candidaté, Relancé, Réponse, Entretien, Offre, " +
    "Refusé, Sans nouvelles), comme un glisser-déposer dans l'app. Demande d'abord la confirmation de la personne. " +
    "Plusieurs candidatures vers la même étape : `changer_etape_lot`. Pour écarter une offre, utiliser `mettre_de_cote` ; " +
    "pour retirer une carte jamais envoyée, `retirer_du_pipeline`. N'envoie rien à l'employeur. Rend un jeton `annuler`.",
  input: z.object({
    candidature_id: uuidArg("candidature_id").describe("Identifiant de la candidature (rendu par `suivi`)."),
    etape: z.string().trim().min(1).describe(ETAPE_DESCRIPTION),
    date: z.iso.date().optional().describe("Date réelle de l'étape (AAAA-MM-JJ), y compris passée ; défaut : aujourd'hui."),
  }),
  output: z.object({
    statut: z.enum(["deplacee", "deja_a_cette_etape", "refusee"]).describe("refusee = la personne n'a pas confirmé : rien n'a été écrit."),
    candidature: candidatureRef,
    etape_precedente: z.string(),
    message: z.string(),
    annulation: annulationRef,
  }),
  // Écrase l'étape précédente (tracée dans la timeline) ; rejouer la même étape ne change plus rien.
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },

  async run(ctx, { candidature_id, etape, date }) {
    const target = etapeCible(etape);
    const app = await candidatureById(ctx.db, candidature_id);
    if (!app) throw new KairoError("introuvable", "Candidature introuvable pour ce compte.");
    const offre = app.opportunity ? { id: app.opportunity.id, titre: app.opportunity.title, entreprise: app.opportunity.company } : null;
    const before = stepLabel(app.status);
    if (app.status === target && (!date || target !== "applied" || app.applied_at === date)) {
      return {
        statut: "deja_a_cette_etape" as const,
        candidature: { id: app.id, etape: before, offre },
        etape_precedente: before,
        message: `Déjà à l'étape ${before}.`,
        annulation: null,
      };
    }
    await assertWriteAccess(ctx.db);

    const label = offerLabel(app.opportunity);
    const decision = await confirmer(ctx, `Passer « ${label} » de ${before} à ${stepLabel(target)} ?`, [
      { objet: label, avant: before, apres: stepLabel(target) },
    ]);
    if (decision === "refuse") {
      return {
        statut: "refusee" as const,
        candidature: { id: app.id, etape: before, offre },
        etape_precedente: before,
        message: "Rien n'a changé.",
        annulation: null,
      };
    }

    // Garde `updated_at` : si la candidature a bougé depuis la lecture, `conflit` et rien d'écrit.
    const saved = await updateStatus(ctx.db, app, target, date ?? ctx.clock.today());
    const journal = new Journal();
    const unite = journal
      .unite(label, stepLabel(target), before)
      .modification("application", app.id, statusBefore(app, saved.patch), saved.patch, saved.updated_at);
    const content = `Passé en ${stepLabel(target)}.`;
    const activityId = stableUuid(ctx.user.userId, "changer_etape", app.id, target, saved.updated_at);
    if (await addActivity(ctx.db, { id: activityId, applicationId: app.id, type: "status_change", content })) {
      unite.ajout("activity", activityId, { ecrit: { type: "status_change", content } });
    }
    const annulation = await enregistrer(ctx, "changer_etape", journal);
    ctx.log.info("écriture", { action: "changer_etape", from: app.status, to: target });
    return {
      statut: "deplacee" as const,
      candidature: { id: app.id, etape: stepLabel(target), offre },
      etape_precedente: before,
      message: `Passée de ${before} à ${stepLabel(target)}.`,
      annulation,
    };
  },

  render(out) {
    const o = out.candidature.offre;
    return `${o ? `${out.message} — ${o.entreprise} — ${o.titre}` : out.message}${annulationTexte(out.annulation)}`;
  },
});
