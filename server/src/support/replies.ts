// SPDX-License-Identifier: MPL-2.0
/**
 * Plain-language, safe-to-forward reply previews for support interactions.
 *
 * Every reply is strictly sanitised (signed URLs, tokens, secrets and hidden
 * identities stripped) and never sent automatically by Lolly Work.
 */
import { sanitizeSafeReply } from './redact.ts';

export type SupportReplyLanguage = 'en' | 'de' | 'fr' | 'es' | 'ar';
export const SUPPORT_REPLY_LANGUAGES: readonly SupportReplyLanguage[] = ['en', 'de', 'fr', 'es', 'ar'];

export type SupportReasonCode =
  | 'wrong_account'
  | 'account_disabled'
  | 'invite_expired'
  | 'invite_revoked'
  | 'invite_pending'
  | 'access_request_pending'
  | 'access_request_declined'
  | 'conflicting_policy'
  | 'partner_scope_restriction'
  | 'partner_excluded_from_instance_audience'
  | 'multi_programme_scope'
  | 'project_membership_expired'
  | 'not_a_project_member'
  | 'insufficient_project_role'
  | 'project_archived'
  | 'project_unavailable'
  | 'project_restricted_from_support'
  | 'campaign_unavailable'
  | 'campaign_restricted_from_support'
  | 'pending_approval'
  | 'missing_proof'
  | 'approval_rejected'
  | 'separation_of_duties'
  | 'export_requires_approval'
  | 'tool_hidden_by_policy'
  | 'download_expired'
  | 'delivery_awaiting_approval'
  | 'delivery_pending'
  | 'remote_delivery_failed'
  | 'delivery_rejected'
  | 'delivery_cancelled'
  | 'delivery_completed'
  | 'local_only_or_interrupted'
  | 'scope_restricted'
  | 'access_allowed';

export interface ReplyTemplateParams {
  workspace: string;
  maskedExpected?: string | null;
  maskedSignedIn?: string | null;
  scheduledAt?: string | null;
  whoCanHelp: string;
  forbiddenValues?: ReadonlyArray<string | null | undefined>;
}

export function normalizeReplyLanguage(raw: unknown): SupportReplyLanguage {
  const code = typeof raw === 'string' ? raw.trim().toLowerCase().split(/[-_]/)[0] : '';
  if (code === 'de' || code === 'fr' || code === 'es' || code === 'ar') return code;
  return 'en';
}

export function replyDirection(lang: SupportReplyLanguage): 'ltr' | 'rtl' {
  return lang === 'ar' ? 'rtl' : 'ltr';
}

function englishReply(code: SupportReasonCode, p: ReplyTemplateParams): string {
  const expected = p.maskedExpected ? ` (${p.maskedExpected})` : '';
  const signedIn = p.maskedSignedIn ? ` (${p.maskedSignedIn})` : '';
  switch (code) {
    case 'wrong_account':
      return `The invitation for ${p.workspace} was sent to a different account${expected}. You are currently signed in with another account${signedIn}. Please sign out and sign in with the invited account, or ask ${p.whoCanHelp} if the invitation should be moved to your current address.`;
    case 'account_disabled':
      return `Your account in ${p.workspace} is currently disabled, so sign-in and workspace items are blocked. Please contact ${p.whoCanHelp} to review and re-enable your account.`;
    case 'invite_expired':
      return `Your invitation to ${p.workspace} expired before it was accepted. Please ask ${p.whoCanHelp} to issue a fresh invitation.`;
    case 'invite_revoked':
      return `Your earlier invitation to ${p.workspace} is no longer active. Please ask ${p.whoCanHelp} if you still need access.`;
    case 'invite_pending':
      return `Your invitation to ${p.workspace} is still waiting to be accepted. Please open your invitation link and sign in with the invited address${expected}.`;
    case 'access_request_pending':
      return `Your access request for ${p.workspace} is still waiting for review. ${p.whoCanHelp} needs to approve it before you can open the work.`;
    case 'access_request_declined':
      return `Your previous access request was not approved. Please check with ${p.whoCanHelp} if you need to request access again with updated details.`;
    case 'conflicting_policy':
      return `A workspace policy rule currently denies this action on your account in ${p.workspace}, even if your role normally allows it. Please contact ${p.whoCanHelp} to review the policy.`;
    case 'partner_scope_restriction':
      return `Your partner account in ${p.workspace} is scoped to your active partner programme and cannot run this internal action. Please contact ${p.whoCanHelp} if you need a different programme tool or permission.`;
    case 'partner_excluded_from_instance_audience':
      return `This project is shared only with internal workspace members, which does not automatically include partner accounts. Please ask ${p.whoCanHelp} to share it directly with you or your partner programme.`;
    case 'multi_programme_scope':
      return `Your account belongs to more than one partner programme in ${p.workspace}, and each programme controls its own tools and projects. Please confirm which programme you are working under, or contact ${p.whoCanHelp} to check that programme's membership.`;
    case 'project_membership_expired':
      return `Your time-limited membership on this project has ended. Please ask ${p.whoCanHelp} to extend or restore your access.`;
    case 'not_a_project_member':
      return `Your current account does not have access to this project yet. You can request access from the project link or ask ${p.whoCanHelp} to add you.`;
    case 'insufficient_project_role':
      return `Your current access level on this project is read-only or comment-only, so it does not allow this change. Please ask ${p.whoCanHelp} for edit access.`;
    case 'project_archived':
      return `This project has been archived in ${p.workspace} and is no longer open for editing. Please check with ${p.whoCanHelp} if it needs to be reopened.`;
    case 'project_unavailable':
    case 'campaign_unavailable':
      return `This item is currently unavailable in ${p.workspace} (it may have been removed, archived, or the link may be incomplete). Please check the link or ask ${p.whoCanHelp}.`;
    case 'project_restricted_from_support':
    case 'campaign_restricted_from_support':
    case 'scope_restricted':
      return `Support cannot inspect private project or restricted scope details directly. Please contact ${p.whoCanHelp}, who can check membership and permissions for this work.`;
    case 'pending_approval':
      return `Your submission is currently waiting for approval. ${p.whoCanHelp} needs to review it before it can proceed.`;
    case 'missing_proof':
      return `Your submission was returned because a required proof or file was missing. Please attach the updated proof and submit a new review request.`;
    case 'approval_rejected':
      return `Your submission was returned during review and cannot be resumed in place. Please update the piece and submit a new approval request.`;
    case 'separation_of_duties':
      return `The person who submitted a piece cannot approve their own request. Please ask another eligible reviewer (${p.whoCanHelp}) to complete the review.`;
    case 'export_requires_approval':
      return `Direct downloads for this tool require approval first in ${p.workspace}. Please submit your piece for review so ${p.whoCanHelp} can approve it.`;
    case 'tool_hidden_by_policy':
      return `This tool is not currently enabled for your account or programme in ${p.workspace}. Please contact ${p.whoCanHelp} to confirm availability.`;
    case 'download_expired':
      return `The downloadable file for this server render has expired under retention policy, though its receipt record remains. Please open the piece and run the export again to generate a fresh file.`;
    case 'delivery_awaiting_approval':
      return `Your export is staged in ${p.workspace} and waiting for approval before it is delivered to the destination.`;
    case 'delivery_pending':
      return p.scheduledAt
        ? `Your export is scheduled for delivery in ${p.workspace} at ${p.scheduledAt}. It has not been lost and will be sent when that window opens.`
        : `Your remote export or delivery is still queued or in progress in ${p.workspace}. Please check back shortly.`;
    case 'remote_delivery_failed':
      return `The remote export or delivery did not complete in ${p.workspace}. Your source work is unaffected; please retry the export or contact ${p.whoCanHelp} to check the destination.`;
    case 'delivery_rejected':
      return `This delivery was declined during approval review and was not sent to the destination. Please review the feedback and submit a new version if needed.`;
    case 'delivery_cancelled':
      return `This remote delivery was cancelled in ${p.workspace} before completion and was not sent to the destination. Please export and submit again if you still need it delivered.`;
    case 'delivery_completed':
      return `Lolly Work confirms this server export or delivery completed successfully. If you cannot find the file locally, check your destination or run a fresh download from your project.`;
    case 'local_only_or_interrupted':
      return `Lolly Work has no server export or delivery record for this file. Exports created directly in your browser or app stay on your device, so the file may be in your local Downloads folder or the export may have been interrupted before finishing if the tab or app closed. Please check your device Downloads folder or export the piece again.`;
    case 'access_allowed':
      return `Your account in ${p.workspace} currently has permission to complete this task. Please refresh the page or sign in again with your active account${signedIn || expected} and try once more.`;
  }
}

function localizedReply(lang: SupportReplyLanguage, code: SupportReasonCode, p: ReplyTemplateParams): string {
  const expected = p.maskedExpected ? ` (${p.maskedExpected})` : '';
  if (lang === 'de') {
    switch (code) {
      case 'wrong_account':
        return `Die Einladung für ${p.workspace} wurde an ein anderes Konto${expected} gesendet. Bitte melden Sie sich ab und mit dem eingeladenen Konto an, oder wenden Sie sich an ${p.whoCanHelp}.`;
      case 'account_disabled':
        return `Ihr Konto in ${p.workspace} ist derzeit deaktiviert. Bitte wenden Sie sich an ${p.whoCanHelp}, um den Zugang wieder zu aktivieren.`;
      case 'invite_expired':
        return `Ihre Einladung für ${p.workspace} ist abgelaufen. Bitte bitten Sie ${p.whoCanHelp} um eine neue Einladung.`;
      case 'download_expired':
        return `Die Datei dieses Server-Exports ist gemäß Aufbewahrungsfrist abgelaufen. Bitte öffnen Sie das Projekt und starten Sie den Export erneut.`;
      case 'delivery_pending':
      case 'delivery_awaiting_approval':
        return `Ihr Export befindet sich noch in der Warteschlange oder wartet auf Freigabe in ${p.workspace}. Bitte prüfen Sie den Status in Kürze erneut.`;
      case 'local_only_or_interrupted':
        return `In ${p.workspace} liegt kein Server-Exportprotokoll vor. Exporte aus dem Browser oder der App bleiben lokal auf Ihrem Gerät. Bitte prüfen Sie Ihren Download-Ordner oder starten Sie den Export erneut.`;
      default:
        return englishReply(code, p);
    }
  }
  if (lang === 'fr') {
    switch (code) {
      case 'wrong_account':
        return `L'invitation pour ${p.workspace} a été envoyée à un autre compte${expected}. Veuillez vous déconnecter et vous connecter avec le compte invité, ou contacter ${p.whoCanHelp}.`;
      case 'account_disabled':
        return `Votre compte dans ${p.workspace} est actuellement désactivé. Veuillez contacter ${p.whoCanHelp} pour le réactiver.`;
      case 'invite_expired':
        return `Votre invitation pour ${p.workspace} a expiré. Veuillez demander une nouvelle invitation à ${p.whoCanHelp}.`;
      case 'download_expired':
        return `Le fichier téléchargeable de cet export serveur a expiré selon la politique de rétention. Veuillez relancer l'export depuis votre projet.`;
      case 'delivery_pending':
      case 'delivery_awaiting_approval':
        return `Votre export est toujours en attente de validation ou de livraison dans ${p.workspace}. Veuillez vérifier à nouveau sous peu.`;
      case 'local_only_or_interrupted':
        return `${p.workspace} ne dispose d'aucun enregistrement serveur pour cet export. Les exports réalisés dans le navigateur restent sur votre appareil. Vérifiez votre dossier Téléchargements ou relancez l'export.`;
      default:
        return englishReply(code, p);
    }
  }
  if (lang === 'es') {
    switch (code) {
      case 'wrong_account':
        return `La invitación para ${p.workspace} se envió a otra cuenta${expected}. Cierra sesión e inicia sesión con la cuenta invitada, o consulta con ${p.whoCanHelp}.`;
      case 'account_disabled':
        return `Tu cuenta en ${p.workspace} está deshabilitada actualmente. Contacta con ${p.whoCanHelp} para revisarla y reactivarla.`;
      case 'invite_expired':
        return `Tu invitación para ${p.workspace} caducó antes de aceptarse. Pide una nueva invitación a ${p.whoCanHelp}.`;
      case 'download_expired':
        return `El archivo descargable de esta exportación en servidor ha caducado por retención. Vuelve a generar la exportación desde el proyecto.`;
      case 'delivery_pending':
      case 'delivery_awaiting_approval':
        return `Tu exportación sigue pendiente de aprobación o entrega en ${p.workspace}. Vuelve a comprobarlo en unos minutos.`;
      case 'local_only_or_interrupted':
        return `${p.workspace} no tiene registro en servidor de esta exportación. Las exportaciones locales permanecen en tu dispositivo; revisa la carpeta de Descargas o repite la exportación.`;
      default:
        return englishReply(code, p);
    }
  }
  if (lang === 'ar') {
    switch (code) {
      case 'wrong_account':
        return `تم إرسال الدعوة إلى ${p.workspace} لحساب آخر${expected}. يرجى تسجيل الخروج وتسجيل الدخول بالحساب المدعو، أو التواصل مع ${p.whoCanHelp}.`;
      case 'account_disabled':
        return `حسابك في ${p.workspace} معطل حالياً ولا يمكنه تسجيل الدخول. يرجى التواصل مع ${p.whoCanHelp} لمراجعة الحساب وإعادة تفعيله.`;
      case 'invite_expired':
        return `انتهت صلاحية دعوتك إلى ${p.workspace} قبل قبولها. يرجى طلب دعوة جديدة من ${p.whoCanHelp}.`;
      case 'download_expired':
        return `انتهت مدة الاحتفاظ بملف التصدير على الخادم. يرجى فتح المشروع وإعادة التصدير للحصول على ملف جديد.`;
      case 'delivery_pending':
      case 'delivery_awaiting_approval':
        return `لا يزال التصدير قيد الانتظار أو بانتظار الموافقة في ${p.workspace}. يرجى التحقق مرة أخرى بعد قليل.`;
      case 'local_only_or_interrupted':
        return `لا يوجد سجل تصدير على خادم ${p.workspace} لهذا الملف. تبقى الملفات المصدرة محلياً على جهازك؛ يرجى فحص مجلد التنزيلات أو إعادة التصدير.`;
      default:
        return englishReply(code, p);
    }
  }
  return englishReply(code, p);
}

/** Build a strictly sanitised, copy-only reply preview for the requested language. */
export function buildSafeReplyPreview(
  language: unknown,
  code: SupportReasonCode,
  params: ReplyTemplateParams,
): { language: SupportReplyLanguage; direction: 'ltr' | 'rtl'; text: string; autoSendSupported: false } {
  const lang = normalizeReplyLanguage(language);
  const raw = localizedReply(lang, code, params);
  return {
    language: lang,
    direction: replyDirection(lang),
    text: sanitizeSafeReply(raw, { forbiddenValues: params.forbiddenValues, maskFullEmails: true }),
    autoSendSupported: false,
  };
}
