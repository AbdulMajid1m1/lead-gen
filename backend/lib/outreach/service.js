import prisma from "../../prismaClient.js";
import { sendMail } from "./mailer.js";
import { findReplies, canReceive } from "./inbox.js";
import { recordBounce } from "./deliverability.js";
import { classifyAutoReply } from "./autoReply.js";
import { classifyOptOut, isUnsubscribeSubject } from "./optOut.js";
import { sendWhatsAppText, getWhatsAppAccount, listWhatsAppAccounts } from "./whatsapp.js";
import { resolveSignature, signatureSuffix, signatureForRecipient } from "./signature.js";
import { postalAddressRequiredFor } from "./sendPolicy.js";
import { toActor } from "./attribution.js";
import { followUpTemplate, productFollowUpTemplate, whatsappFollowUpTemplate } from "../research/templates.js";
import { gatherFacts, promotedProductForLead } from "../research/compose.js";
import { onInitialSent, onFollowUpSent, onReplyReceived, onFollowUpsExhausted, onOptOut } from "./leadStatus.js";
import { SERVICE_LABELS } from "../scoring/scoreEngine.js";
import { log } from "../../utils/logger.js";

const logger = log("outreach:service");

const ACTIVE = { status: { not: "DISABLED" } };

const DAY_MS = 86_400_000;

/**
 * When the next chase on this thread is due, or null when the sequence is spent.
 *
 * `followUpDays` is the gap *before* each follow-up: [3, 7] means chase 3 days
 * after the initial message, then 7 days after that one. Shared by email and
 * WhatsApp so both channels honour one definition of the cadence.
 *
 * @param {{followUpDays: unknown, maxFollowUps: number}} config
 * @param {number} followUpsSent how many chases have already gone out
 */
export const nextFollowUpDate = (config, followUpsSent = 0) => {
  const days = Array.isArray(config?.followUpDays) ? config.followUpDays : [3, 7];
  const max = Number.isFinite(config?.maxFollowUps) ? config.maxFollowUps : 2;
  if (followUpsSent >= max) return null;
  const gap = Number(days[followUpsSent]);
  return Number.isFinite(gap) && gap > 0 ? new Date(Date.now() + gap * DAY_MS) : null;
};

/** Every usable mailbox, default first, then oldest first. */
export const listAccounts = () =>
  prisma.emailAccount.findMany({ where: ACTIVE, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] });

/**
 * Resolve the mailbox to send from: the one asked for by id, else the default,
 * else the oldest connected one. Returns null when nothing is connected — or
 * when a specific id was asked for and it is not a usable account.
 */
export const getAccount = async (accountId = null) => {
  if (accountId) return prisma.emailAccount.findFirst({ where: { id: accountId, ...ACTIVE } });
  return (
    (await prisma.emailAccount.findFirst({ where: { isDefault: true, ...ACTIVE } })) ||
    prisma.emailAccount.findFirst({ where: ACTIVE, orderBy: { createdAt: "asc" } })
  );
};

const domainOf = (email) => String(email).split("@")[1]?.toLowerCase() || "";

/**
 * A lead set to MANUAL belongs to a person: nothing automated may write to it
 * (campaign drains, autopilot top-ups, scheduled chases). A send someone
 * makes by hand is exactly what MANUAL is for, so `automated` decides.
 * Worded without "failed" so a campaign records it as SKIPPED, not FAILED.
 */
export const manualLeadRefusal = (lead, automated) =>
  automated && lead?.sendMode === "MANUAL"
    ? "This lead is set to Manual — a person sends to it, so LeadSignal sends nothing automatically until it is switched back to Auto."
    : null;

/**
 * The compliance gate. Every send — initial, follow-up, manual or automated —
 * goes through here.
 *
 * `signature` is the sign-off this message will actually carry, which the gate
 * needs because in two markets the legality of the send depends on what is in
 * the footer, not only on where the recipient is.
 */
export const sendIsBlocked = async ({ lead, recipientEmail, signature = undefined, automated = false }) => {
  // The same locked set the campaign builder uses. A follow-up used to check
  // only the first two, so a lead disqualified after the first email still got
  // chased three days later.
  if (["DO_NOT_CONTACT", "ARCHIVED", "DISQUALIFIED", "NOT_INTERESTED", "CONVERTED"].includes(lead.status)) {
    return `Lead status is ${lead.status}.`;
  }
  const manual = manualLeadRefusal(lead, automated);
  if (manual) return manual;
  const suppressed = await prisma.suppressionEntry.findFirst({
    where: {
      OR: [
        { kind: "EMAIL", value: { equals: recipientEmail, mode: "insensitive" } },
        { kind: "DOMAIN", value: { equals: domainOf(recipientEmail), mode: "insensitive" } },
      ],
    },
  });
  if (suppressed) return `${recipientEmail} is on the suppression list (${suppressed.kind.toLowerCase()}).`;
  const contact = await prisma.contact.findFirst({
    where: { companyId: lead.companyId, kind: "EMAIL", value: { equals: recipientEmail, mode: "insensitive" } },
  });
  if (contact?.isSuppressed) return "This contact is suppressed.";

  // The US is an ALLOWED market — but only for a message carrying the sender's
  // real postal address, and the same goes for Canada. The country verdict on
  // its own is not permission, so this is checked here rather than alongside
  // it: without the footer the send is unlawful however good the lead is.
  //
  // `undefined` means the caller did not resolve a sign-off, which is the one
  // case this cannot judge and must not silently wave through.
  const postal = postalAddressRequiredFor(lead.company?.countryCode);
  if (postal && !String(signature?.postalAddress || "").trim()) {
    return signature === undefined
      ? `No sign-off was resolved for this send, and ${postal.law} requires the sender's postal address in the message.`
      : `${postal.law} requires the sender's postal address in every commercial email. Add one to the "${signature?.name || "default"}" sign-off in Settings before writing to this market.`;
  }
  return null;
};

/** Phone-side compliance gate, mirroring the email one. */
export const phoneSendIsBlocked = async ({ lead, phone, automated = false }) => {
  if (["DO_NOT_CONTACT", "ARCHIVED"].includes(lead.status)) {
    return `Lead status is ${lead.status}.`;
  }
  const manual = manualLeadRefusal(lead, automated);
  if (manual) return manual;
  const digits = String(phone).replace(/\D/g, "");
  const tail = digits.slice(-9);
  const matches = (value) => value.replace(/\D/g, "").endsWith(tail);

  const suppressed = await prisma.suppressionEntry.findMany({ where: { kind: "PHONE" }, select: { value: true } });
  if (suppressed.some((s) => matches(s.value))) return `${phone} is on the suppression list.`;

  const suppressedContacts = await prisma.contact.findMany({
    where: { companyId: lead.companyId, kind: "PHONE", isSuppressed: true },
    select: { value: true },
  });
  if (suppressedContacts.some((c) => matches(c.value))) return "This contact is suppressed.";
  return null;
};

/**
 * Send a WhatsApp message for a lead and open (or extend) a tracked thread.
 * Same lifecycle as email: lead goes CONTACTED, replies land in the thread.
 */
export const sendWhatsAppForLead = async ({
  leadId, phone, message, waAccountId = null, signatureId = undefined, sentBy = null, automated = false,
}) => {
  const actor = toActor(sentBy);
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, include: { company: true } });
  if (!lead) return { ok: false, error: "Lead not found." };

  const device = await getWhatsAppAccount(waAccountId);
  if (!device) return { ok: false, error: "No WhatsApp device is linked yet. Add one in Settings." };

  const blocked = await phoneSendIsBlocked({ lead, phone, automated });
  if (blocked) return { ok: false, error: blocked };

  // The chat form of the signature: two lines, no rule. A formatted block in a
  // WhatsApp bubble reads as spam.
  const signature = await resolveSignature({ signatureId: signatureId ?? device.signatureId ?? undefined });
  const text = `${message}${signatureSuffix(message, signatureForRecipient(signature, lead.company?.countryCode), { channel: "WHATSAPP" })}`;

  const sent = await sendWhatsAppText({ accountId: device.id, phone, text });
  if (!sent.ok) return { ok: false, error: sent.error };

  // Day one of the ramp is the first day this number actually sent outreach,
  // not the day it was paired: a device can sit linked for weeks before anyone
  // uses it, and starting the clock at pairing would hand a cold number its
  // full daily cap on the first real send.
  if (!device.warmupStartedAt) {
    await prisma.whatsAppAccount.update({ where: { id: device.id }, data: { warmupStartedAt: new Date() } })
      .catch(() => {});
  }

  const digits = String(phone).replace(/\D/g, "");
  // Scoped to the device: the same lead may be in conversation on two phones.
  const existing = await prisma.outreachThread.findFirst({
    where: {
      leadId, channel: "WHATSAPP", waAccountId: device.id,
      recipientEmail: { endsWith: digits.slice(-9) },
    },
  });

  let thread;
  if (existing) {
    // Messaging an open thread by hand *is* a follow-up, and it resets the
    // clock — the scheduler must not fire again three days after the original
    // message when a human already chased today. Messaging a thread that was
    // replied to or closed starts a fresh round instead.
    const isManualFollowUp = existing.status === "AWAITING_REPLY";
    const followUpsSent = isManualFollowUp ? existing.followUpsSent + 1 : 0;

    await prisma.outreachMessage.create({
      data: {
        threadId: existing.id, direction: "OUTBOUND",
        kind: isManualFollowUp ? "FOLLOW_UP" : "INITIAL",
        subject: "WhatsApp message", body: text.slice(0, 8000),
        messageId: sent.messageId, sentAt: new Date(),
        sentById: actor?.id ?? null, sentByName: actor?.name ?? null,
      },
    });
    thread = await prisma.outreachThread.update({
      where: { id: existing.id },
      data: {
        status: "AWAITING_REPLY",
        lastOutboundAt: new Date(),
        followUpsSent,
        nextFollowUpAt: nextFollowUpDate(device, followUpsSent),
      },
    });
  } else {
    thread = await prisma.outreachThread.create({
      data: {
        leadId, channel: "WHATSAPP", waAccountId: device.id,
        recipientEmail: digits, subject: `WhatsApp — ${lead.company.name}`.slice(0, 255),
        status: "AWAITING_REPLY", lastOutboundAt: new Date(), signatureId: signature?.id ?? null,
        nextFollowUpAt: nextFollowUpDate(device, 0),
        startedById: actor?.id ?? null, startedByName: actor?.name ?? null,
        messages: {
          create: {
            direction: "OUTBOUND", kind: "INITIAL",
            subject: "WhatsApp message", body: text.slice(0, 8000),
            messageId: sent.messageId, sentAt: new Date(),
            sentById: actor?.id ?? null, sentByName: actor?.name ?? null,
          },
        },
      },
    });
  }

  await onInitialSent({
    leadId, currentStatus: lead.status, channel: "WHATSAPP",
    recipient: digits, via: device.label,
  });

  logger.info({ leadId, phone: digits, threadId: thread.id, sentBy: actor?.id || "system", nextFollowUpAt: thread.nextFollowUpAt }, "WhatsApp outreach sent");
  return { ok: true, thread };
};

/**
 * Send the initial pitch for a lead and open a tracked thread.
 * Marks the lead CONTACTED and schedules the first follow-up.
 */
/**
 * When a person has chosen to write to someone *else* at a company whose shared
 * inbox already had a first email, the duplicate guard below steps aside, but
 * only for that. It still refuses the same address twice, and it refuses once
 * anyone at the company has answered: that conversation belongs to whoever is
 * handling it now, not to a second opener.
 *
 * Worded without "failed" so a campaign records it as SKIPPED.
 *
 * @param {{recipientEmail: string, status: string}[]} threads the lead's email threads
 * @param {string} to the address about to be written to
 * @returns {string|null} why not, or null to let it through
 */
export const newPersonRefusal = (threads, to) => {
  const target = String(to || "").trim().toLowerCase();
  if ((threads || []).some((t) => String(t.recipientEmail || "").trim().toLowerCase() === target)) {
    return `${to} has already been written to — a new-person email must go to someone not yet contacted.`;
  }
  const answered = (threads || []).find((t) => t.status === "REPLIED");
  if (answered) {
    return `${answered.recipientEmail} already replied — carry on that conversation instead of opening a second one.`;
  }
  return null;
};

export const sendInitialEmail = async ({
  account, leadId, to, subject, body, draftId = null, signatureId = undefined, sentBy = null, automated = false,
  newPersonAtCompany = false,
}) => {
  const actor = toActor(sentBy);
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, include: { company: true } });
  if (!lead) return { ok: false, error: "Lead not found." };

  // Has someone already made this exact approach?
  //
  // The campaign builder records "Already in an email conversation" as a skip,
  // but it decides that when the queue is *built* and never looks again — and a
  // lead can sit in two queues at once. 113 of 114 practices queued for the
  // dental batch were also pending in the paused UK autopilot lane, one resume
  // away from a second, different first-contact from the same sender. That is
  // the worst thing this system can do to a prospect, so it is rechecked here,
  // where the send actually happens.
  //
  // Bounded to 30 days rather than forever: pitching a business a genuinely
  // different offer months later is legitimate outreach, and a thread that was
  // never answered stays AWAITING_REPLY indefinitely, so status alone would
  // lock the whole book out permanently.
  const recentThread = await prisma.outreachThread.findFirst({
    where: {
      leadId, channel: "EMAIL",
      lastOutboundAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
    },
    orderBy: { lastOutboundAt: "desc" },
    select: { lastOutboundAt: true, recipientEmail: true },
  });
  if (recentThread && !newPersonAtCompany) {
    const days = Math.round((Date.now() - recentThread.lastOutboundAt.getTime()) / 86400000);
    return {
      ok: false,
      error: `Already emailed ${days === 0 ? "today" : `${days} day${days === 1 ? "" : "s"} ago`} at ${recentThread.recipientEmail} — not sending a second first-contact.`,
    };
  }
  if (recentThread) {
    // Every thread, not only the recent ones: a reply from months ago still
    // means a person at this company is already talking to us.
    const threads = await prisma.outreachThread.findMany({
      where: { leadId, channel: "EMAIL" },
      select: { recipientEmail: true, status: true },
    });
    const refusal = newPersonRefusal(threads, to);
    if (refusal) return { ok: false, error: refusal };
  }

  // Resolved before the gate, not after: in the US and Canada what the footer
  // carries is part of whether the send is lawful at all.
  const signature = await resolveSignature({ signatureId, account });
  const blocked = await sendIsBlocked({ lead, recipientEmail: to, signature, automated });
  if (blocked) return { ok: false, error: blocked };

  // The concept made for this company goes with the opener only. The newest
  // one wins, so re-importing a lead with a better image replaces the old.
  const attachments = await prisma.leadAttachment.findMany({
    where: { leadId }, orderBy: { createdAt: "desc" }, take: 1,
  });
  const sent = await sendMail({
    account, to, subject, body, attachments,
    signature: signatureForRecipient(signature, lead.company?.countryCode),
  });
  if (!sent.ok) return { ok: false, error: `Sending failed: ${sent.error}` };
  // The thread shows what the recipient got, attachment included.
  if (attachments.length) sent.text = `${sent.text || body}\n\n[Attached: ${attachments.map((a) => a.filename).join(", ")}]`;

  // A draft whose authored sequence is empty asked for no chase at all.
  const draftChases = draftId
    ? (await prisma.leadEmailDraft.findUnique({ where: { id: draftId }, select: { followUps: true } }))?.followUps
    : null;
  const nextFollowUpAt = Array.isArray(draftChases) && draftChases.length === 0 ? null : nextFollowUpDate(account, 0);

  const thread = await prisma.outreachThread.create({
    data: {
      leadId, accountId: account.id,
      recipientEmail: to, subject: subject.slice(0, 255),
      status: "AWAITING_REPLY",
      lastOutboundAt: new Date(),
      nextFollowUpAt,
      signatureId: signature?.id ?? null,
      startedById: actor?.id ?? null, startedByName: actor?.name ?? null,
      messages: {
        create: {
          direction: "OUTBOUND", kind: "INITIAL",
          subject: subject.slice(0, 255), body: (sent.text || body).slice(0, 8000),
          messageId: sent.messageId, draftId, sentAt: new Date(),
          sentById: actor?.id ?? null, sentByName: actor?.name ?? null,
        },
      },
    },
    include: { messages: true },
  });

  if (newPersonAtCompany) {
    // The shared inbox's "just following up" would now land beside a personal
    // note to the very person it was trying to reach. Stop it; the thread stays
    // open, so a late reply from that inbox is still picked up.
    await prisma.outreachThread.updateMany({
      where: { leadId, channel: "EMAIL", id: { not: thread.id }, status: "AWAITING_REPLY", nextFollowUpAt: { not: null } },
      data: { nextFollowUpAt: null },
    });
  }

  await onInitialSent({
    leadId, currentStatus: lead.status, channel: "EMAIL",
    recipient: to, via: account.email,
  });

  logger.info({ leadId, to, threadId: thread.id, sentBy: actor?.id || "system", nextFollowUpAt }, "outreach email sent");
  return { ok: true, thread };
};

/**
 * The authored chase for this step, when the opener's draft carried its own
 * sequence: `{ body, last }`, `{ done: true }` once the sequence has run out,
 * or null when the draft had none and the templates apply.
 */
export const authoredChase = (followUps, followUpNumber) => {
  if (!Array.isArray(followUps)) return null;
  const body = followUps[followUpNumber - 1];
  if (typeof body !== "string" || !body.trim()) return { done: true };
  return { body: body.trim(), last: followUpNumber >= followUps.length };
};

/** Everything we have sent on a thread so far, subject included, as one text. */
const alreadySaidIn = (thread) =>
  [thread.subject, ...(thread.messages || []).filter((m) => m.direction === "OUTBOUND").map((m) => m.body)]
    .filter(Boolean)
    .join("\n\n");

/**
 * Send one follow-up on a thread (manual click or the scheduler).
 *
 * `sentBy` is null when the scheduler fires it, and that null is meaningful:
 * the thread then reads "sent automatically" rather than crediting the chase to
 * whoever happened to open the first email.
 */
export const sendFollowUp = async ({ account, threadId, sentBy = null, automated = false }) => {
  const actor = toActor(sentBy);
  const thread = await prisma.outreachThread.findUnique({
    where: { id: threadId },
    include: { lead: { include: { company: true } }, messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!thread) return { ok: false, error: "Thread not found." };
  if (thread.status !== "AWAITING_REPLY") return { ok: false, error: `Thread is ${thread.status.toLowerCase()} — no follow-up needed.` };
  if (thread.followUpsSent >= account.maxFollowUps) return { ok: false, error: "Follow-up limit reached for this thread." };

  const signature = await resolveSignature({ signatureId: thread.signatureId ?? undefined, account });
  const blocked = await sendIsBlocked({ lead: thread.lead, recipientEmail: thread.recipientEmail, signature, automated });
  if (blocked) return { ok: false, error: blocked };

  const followUpNumber = thread.followUpsSent + 1;

  // An opener written for this lead brings its own chases, and they replace
  // the templates outright — a template chase under a hand-written opener reads
  // as a second, less attentive sender.
  const openerDraftId = thread.messages.find((m) => m.kind === "INITIAL" && m.draftId)?.draftId;
  const openerDraft = openerDraftId
    ? await prisma.leadEmailDraft.findUnique({ where: { id: openerDraftId }, select: { followUps: true } })
    : null;
  const authored = authoredChase(openerDraft?.followUps, followUpNumber);
  if (authored?.done) {
    await prisma.outreachThread.update({ where: { id: threadId }, data: { nextFollowUpAt: null } });
    return { ok: false, error: "This sequence has no more follow-ups." };
  }

  let body = authored?.body;
  if (!authored) {
    const serviceLabel = SERVICE_LABELS[thread.lead.primaryOpportunity] || "software development";
    // Facts give the chase something new to say; a lead that vanished mid-thread
    // still gets the factless variant rather than an error.
    const gathered = await gatherFacts(thread.lead.id).catch(() => null);
    // What this thread has already told them. The opener is often hand-written,
    // so only its own words say which observation it led with.
    const alreadySaid = alreadySaidIn(thread);
    // A promoter lead is chased about the product it was pitched, not about the
    // agency's services — the thread has to read as one conversation.
    const product = await promotedProductForLead(thread.lead.id).catch(() => null);
    ({ body } = product
      ? productFollowUpTemplate({
          company: thread.lead.company, product, followUpNumber, facts: gathered?.facts || [],
        })
      : followUpTemplate({
          company: thread.lead.company,
          serviceLabel,
          serviceKey: thread.lead.primaryOpportunity,
          followUpNumber,
          facts: gathered?.facts || [],
          alreadySaid,
        }));
  }

  const lastOutbound = [...thread.messages].reverse().find((m) => m.direction === "OUTBOUND");
  const subject = thread.subject.startsWith("Re:") ? thread.subject : `Re: ${thread.subject}`;

  // A follow-up signs off the same way the initial email did, so the thread
  // reads as one person rather than two.
  const sent = await sendMail({
    account, to: thread.recipientEmail, subject, body,
    signature: signatureForRecipient(signature, thread.lead.company?.countryCode),
    inReplyTo: lastOutbound?.messageId || null,
    references: thread.messages.filter((m) => m.direction === "OUTBOUND" && m.messageId).map((m) => m.messageId),
  });
  if (!sent.ok) return { ok: false, error: `Sending failed: ${sent.error}` };

  const nextFollowUpAt = authored?.last ? null : nextFollowUpDate(account, followUpNumber);

  await prisma.outreachMessage.create({
    data: {
      threadId, direction: "OUTBOUND", kind: "FOLLOW_UP",
      subject: subject.slice(0, 255), body: (sent.text || body).slice(0, 8000),
      messageId: sent.messageId, generatedBy: authored ? "LLM" : "RULE", sentAt: new Date(),
      sentById: actor?.id ?? null, sentByName: actor?.name ?? null,
    },
  });
  const updated = await prisma.outreachThread.update({
    where: { id: threadId },
    data: { followUpsSent: followUpNumber, lastOutboundAt: new Date(), nextFollowUpAt },
  });

  await onFollowUpSent({
    leadId: thread.leadId, channel: "EMAIL",
    followUpNumber, recipient: thread.recipientEmail,
  });
  if (!nextFollowUpAt) {
    await onFollowUpsExhausted({ leadId: thread.leadId, channel: "EMAIL", recipient: thread.recipientEmail });
  }

  logger.info({ threadId, followUpNumber, nextFollowUpAt }, "follow-up sent");
  return { ok: true, thread: updated };
};

/**
 * Write back into a conversation by hand, as many times as the exchange needs.
 *
 * The difference from `sendFollowUp` is not the transport but the authorship: a
 * follow-up is a generated chase the scheduler is also allowed to send, capped
 * by `maxFollowUps` and counted. This is a person typing, so it is uncapped,
 * never counted as a chase, and always attributed to whoever sent it. Replying
 * to someone who has already answered is the normal case, not an edge one —
 * that is the whole point of not having to open the mailbox.
 *
 * Sending by hand also **stops the automated chase** on that thread. Once a
 * person is in the conversation, a robot sending "just circling back" three
 * days later over the top of a live exchange is the worst thing the system
 * could do, so `nextFollowUpAt` is cleared and the thread goes back to
 * awaiting *their* reply.
 */
export const sendReply = async ({ account, threadId, body, subject = null, signatureId = undefined, sentBy = null }) => {
  const actor = toActor(sentBy);
  const text = String(body || "").trim();
  if (!text) return { ok: false, error: "Write something to send." };

  const thread = await prisma.outreachThread.findUnique({
    where: { id: threadId },
    include: { lead: { include: { company: true } }, messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!thread) return { ok: false, error: "Thread not found." };
  if (thread.channel !== "EMAIL") return { ok: false, error: "This is a WhatsApp thread — reply on that channel." };
  // A bounced address is not a conversation, it is a dead mailbox: sending
  // again would earn a second bounce on a domain that already paid for one.
  if (thread.status === "BOUNCED") {
    return { ok: false, error: "The last message to this address bounced — fix or replace the address first." };
  }

  const signature = await resolveSignature({ signatureId, account });
  const blocked = await sendIsBlocked({ lead: thread.lead, recipientEmail: thread.recipientEmail, signature });
  if (blocked) return { ok: false, error: blocked };

  // Thread against the newest message in the conversation whichever way it
  // travelled: replying to their reply is what keeps our message inside the
  // same conversation in their client, rather than starting a second one.
  const newest = [...thread.messages].reverse().find((m) => m.messageId);
  const references = thread.messages.map((m) => m.messageId).filter(Boolean);

  const finalSubject = (subject?.trim() || (thread.subject.startsWith("Re:") ? thread.subject : `Re: ${thread.subject}`)).slice(0, 255);

  const sent = await sendMail({
    account, to: thread.recipientEmail, subject: finalSubject, body: text,
    signature: signatureForRecipient(signature, thread.lead.company?.countryCode),
    inReplyTo: newest?.messageId || null,
    references,
  });
  if (!sent.ok) return { ok: false, error: `Sending failed: ${sent.error}` };

  await prisma.outreachMessage.create({
    data: {
      threadId, direction: "OUTBOUND", kind: "REPLY",
      subject: finalSubject, body: (sent.text || text).slice(0, 8000),
      // generatedBy stays null: nothing generated this. ParserUsed names the
      // machine that wrote a message, and a person typing is not one of them.
      messageId: sent.messageId, sentAt: new Date(),
      sentById: actor?.id ?? null, sentByName: actor?.name ?? null,
    },
  });

  const updated = await prisma.outreachThread.update({
    where: { id: threadId },
    data: {
      // Back to waiting on them, with no scheduled chase behind it.
      status: "AWAITING_REPLY",
      lastOutboundAt: new Date(),
      nextFollowUpAt: null,
      subject: finalSubject,
    },
    include: {
      messages: {
        orderBy: { createdAt: "asc" },
        include: { sentBy: { select: { id: true, name: true, email: true } } },
      },
    },
  });

  logger.info({ threadId, to: thread.recipientEmail, sentBy: actor?.id || "system" }, "manual reply sent");
  return { ok: true, thread: updated };
};

/**
 * Reply by hand on a WhatsApp thread — the twin of `sendReply` above.
 *
 * Goes out from the device the conversation was opened with, for the same
 * reason the email twin keeps its mailbox: a message arriving from a second
 * number is a stranger joining the chat, not a reply.
 */
export const sendWhatsAppReply = async ({ threadId, body, sentBy = null }) => {
  const actor = toActor(sentBy);
  const text = String(body || "").trim();
  if (!text) return { ok: false, error: "Write something to send." };

  const thread = await prisma.outreachThread.findUnique({
    where: { id: threadId },
    include: { lead: { include: { company: true } } },
  });
  if (!thread) return { ok: false, error: "Thread not found." };
  if (thread.channel !== "WHATSAPP") return { ok: false, error: "This is an email thread — reply on that channel." };

  const device = await getWhatsAppAccount(thread.waAccountId || null);
  if (!device) return { ok: false, error: "The device this chat was opened from is no longer linked." };

  const blocked = await phoneSendIsBlocked({ lead: thread.lead, phone: thread.recipientEmail });
  if (blocked) return { ok: false, error: blocked };

  const sent = await sendWhatsAppText({ accountId: device.id, phone: thread.recipientEmail, text });
  if (!sent.ok) return { ok: false, error: `Sending failed: ${sent.error}` };

  await prisma.outreachMessage.create({
    data: {
      threadId, direction: "OUTBOUND", kind: "REPLY",
      subject: "WhatsApp reply", body: text.slice(0, 8000),
      messageId: sent.messageId, generatedBy: "RULE", sentAt: new Date(),
      sentById: actor?.id ?? null, sentByName: actor?.name ?? null,
    },
  });
  // Answering by hand takes the thread out of the chase sequence: whatever the
  // automation would have said next, a person has now said something better.
  const updated = await prisma.outreachThread.update({
    where: { id: threadId },
    data: { lastOutboundAt: new Date(), nextFollowUpAt: null },
  });
  return { ok: true, thread: updated };
};

/**
 * Send one WhatsApp follow-up on a thread. The email twin above, minus the
 * reply-chain headers WhatsApp has no equivalent of — continuity there comes
 * from the chat itself, so the message just has to be short and human.
 */
export const sendWhatsAppFollowUp = async ({ device, threadId, sentBy = null, automated = false }) => {
  const actor = toActor(sentBy);
  const thread = await prisma.outreachThread.findUnique({
    where: { id: threadId },
    include: { lead: { include: { company: true } }, messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!thread) return { ok: false, error: "Thread not found." };
  if (thread.channel !== "WHATSAPP") return { ok: false, error: "Not a WhatsApp thread." };
  if (thread.status !== "AWAITING_REPLY") return { ok: false, error: `Thread is ${thread.status.toLowerCase()} — no follow-up needed.` };
  if (thread.followUpsSent >= device.maxFollowUps) return { ok: false, error: "Follow-up limit reached for this thread." };

  const blocked = await phoneSendIsBlocked({ lead: thread.lead, phone: thread.recipientEmail, automated });
  if (blocked) return { ok: false, error: blocked };

  const followUpNumber = thread.followUpsSent + 1;
  const serviceLabel = SERVICE_LABELS[thread.lead.primaryOpportunity] || "software development";
  const gathered = await gatherFacts(thread.lead.id).catch(() => null);
  const { body } = whatsappFollowUpTemplate({
    company: thread.lead.company,
    serviceLabel,
    serviceKey: thread.lead.primaryOpportunity,
    followUpNumber,
    facts: gathered?.facts || [],
    alreadySaid: alreadySaidIn(thread),
  });

  // The same sign-off the first message used, so the chat reads as one person.
  const signature = await resolveSignature({ signatureId: thread.signatureId ?? device.signatureId ?? undefined });
  const text = `${body}${signatureSuffix(body, signatureForRecipient(signature, thread.lead.company?.countryCode), { channel: "WHATSAPP" })}`;

  const sent = await sendWhatsAppText({ accountId: device.id, phone: thread.recipientEmail, text });
  if (!sent.ok) return { ok: false, error: `Sending failed: ${sent.error}` };

  const nextFollowUpAt = nextFollowUpDate(device, followUpNumber);

  await prisma.outreachMessage.create({
    data: {
      threadId, direction: "OUTBOUND", kind: "FOLLOW_UP",
      subject: "WhatsApp follow-up", body: text.slice(0, 8000),
      messageId: sent.messageId, generatedBy: "RULE", sentAt: new Date(),
      sentById: actor?.id ?? null, sentByName: actor?.name ?? null,
    },
  });
  const updated = await prisma.outreachThread.update({
    where: { id: threadId },
    data: { followUpsSent: followUpNumber, lastOutboundAt: new Date(), nextFollowUpAt },
  });

  await onFollowUpSent({
    leadId: thread.leadId, channel: "WHATSAPP",
    followUpNumber, recipient: thread.recipientEmail,
  });
  if (!nextFollowUpAt) {
    await onFollowUpsExhausted({ leadId: thread.leadId, channel: "WHATSAPP", recipient: thread.recipientEmail });
  }

  logger.info({ threadId, followUpNumber, nextFollowUpAt }, "WhatsApp follow-up sent");
  return { ok: true, thread: updated };
};

/**
 * Poll the mailbox for replies to open threads. Called by the sync button and
 * by the worker on a schedule.
 */
export const syncReplies = async ({ account }) => {
  if (!canReceive(account)) return { checked: 0, replies: 0, skipped: "send-only mailbox — no inbox to poll" };

  const open = await prisma.outreachThread.findMany({
    where: { accountId: account.id, status: "AWAITING_REPLY" },
    include: {
      messages: { where: { direction: "OUTBOUND" }, select: { messageId: true } },
      lead: { select: { id: true, status: true, company: { select: { domains: { select: { domain: true }, take: 1 } } } } },
    },
  });
  if (!open.length) {
    await prisma.emailAccount.update({ where: { id: account.id }, data: { lastSyncAt: new Date(), lastError: null } });
    return { checked: 0, replies: 0 };
  }

  // Overlap the window by a day so a reply landing mid-sync is never missed.
  const since = account.lastSyncAt
    ? new Date(account.lastSyncAt.getTime() - 86_400_000)
    : new Date(Date.now() - 30 * 86_400_000);

  let hits;
  try {
    hits = await findReplies({
      account,
      since,
      threads: open.map((t) => ({
        id: t.id,
        recipientEmail: t.recipientEmail,
        messageIds: t.messages.map((m) => m.messageId).filter(Boolean),
      })),
    });
  } catch (err) {
    await prisma.emailAccount.update({
      where: { id: account.id },
      data: { status: "ERROR", lastError: String(err.message).slice(0, 500) },
    });
    return { checked: open.length, replies: 0, error: err.message };
  }

  let replies = 0;
  let bounces = 0;
  let autoReplies = 0;
  for (const hit of hits) {
    const exists = hit.messageId
      ? await prisma.outreachMessage.findFirst({ where: { messageId: hit.messageId } })
      : null;
    if (exists) continue;

    const thread = open.find((t) => t.id === hit.threadId);
    if (!thread) continue;

    // A non-delivery report is not an answer. It reaches this loop matched to
    // the thread by the very Message-ID it is reporting on, so without this
    // branch a dead address would mark the thread REPLIED and hand the lead to
    // a human as if somebody had written back.
    if (hit.bounce?.isBounce) {
      const recorded = await recordBounce({ threadId: hit.threadId, hit, classification: hit.bounce });
      if (recorded) bounces += 1;
      continue;
    }

    // Neither is a machine's acknowledgement. A help desk's "your request has
    // been received" and an out-of-office both carry our Message-ID in
    // In-Reply-To, so they match the thread exactly as a person's answer would.
    // Recorded on the thread for the record, but the thread stays open, the
    // follow-ups stay scheduled and the lead does not move to REPLIED.
    // An unsubscribe-button mail is client-generated text, but a person pressed
    // the button — it has to reach the opt-out below, not the auto-reply shelf.
    const auto = isUnsubscribeSubject(hit.subject) ? { isAutoReply: false } : classifyAutoReply({
      from: hit.from, subject: hit.subject, body: hit.snippet || "", headers: hit.headers || "",
      companyDomain: thread.lead?.company?.domains?.[0]?.domain || null,
    });
    if (auto.isAutoReply) {
      await recordAutoReply({ thread, hit, auto });
      autoReplies += 1;
      continue;
    }

    await prisma.outreachMessage.create({
      data: {
        threadId: hit.threadId, direction: "INBOUND", kind: "REPLY",
        subject: (hit.subject || "").slice(0, 255),
        body: (hit.snippet || "(reply detected — open your inbox for the full message)").slice(0, 8000),
        messageId: hit.messageId || null,
        fromAddress: hit.from, receivedAt: hit.date,
      },
    });
    await prisma.outreachThread.update({
      where: { id: hit.threadId },
      data: { status: "REPLIED", repliedAt: hit.date, nextFollowUpAt: null },
    });
    // Moves Lead.status itself, not just the timeline. Until this call existed
    // a replied-to lead still read as CONTACTED everywhere outside the thread.
    await onReplyReceived({
      leadId: thread.leadId, channel: "EMAIL",
      from: hit.from, snippet: hit.snippet || hit.subject,
    });
    // "Unsubscribe" or "no thank you" is still a reply — a person wrote it —
    // but it is also the answer our footer promises to honour.
    const optOut = classifyOptOut({ body: hit.snippet || "", subject: hit.subject || "" });
    if (optOut.isOptOut) {
      await onOptOut({ leadId: thread.leadId, channel: "EMAIL", address: thread.recipientEmail, replyFrom: hit.from, verdict: optOut });
      logger.info({ threadId: thread.id, kind: optOut.kind, phrase: optOut.phrase }, "reply was an opt-out — address suppressed");
    }
    replies += 1;
  }

  await prisma.emailAccount.update({
    where: { id: account.id },
    data: { lastSyncAt: new Date(), status: "CONNECTED", lastError: null },
  });
  logger.info({ checked: open.length, replies, bounces, autoReplies }, "reply sync complete");
  return { checked: open.length, replies, bounces, autoReplies };
};

/**
 * Store a machine's answer without treating it as one.
 *
 * Two cases, told apart by who sent it. An out-of-office from the person we
 * wrote to changes nothing: they will read the message when they are back,
 * and the next follow-up lands then. A ticket acknowledgement from a
 * third-party platform — Menufy's support desk answering for a restaurant —
 * means the address was never the business's at all: it is suppressed so no
 * follow-up chases a ticket queue, the thread is closed, and the lead is
 * handed back with a note saying a real contact is still needed.
 */
const recordAutoReply = async ({ thread, hit, auto }) => {
  await prisma.outreachMessage.create({
    data: {
      threadId: thread.id, direction: "INBOUND", kind: "AUTO_REPLY",
      subject: (hit.subject || "").slice(0, 255),
      body: `[${auto.reason}]\n\n${hit.snippet || ""}`.slice(0, 8000),
      messageId: hit.messageId || null,
      fromAddress: hit.from, receivedAt: hit.date,
    },
  });

  const platform = auto.platform;
  if (!platform) {
    logger.info({ threadId: thread.id, kind: auto.kind, from: hit.from }, "auto-reply recorded — thread left open");
    return;
  }

  // The address reaches a platform's queue, not the business.
  const recipient = thread.recipientEmail.toLowerCase();
  const reason = `Answered by ${platform.domain}'s ticket system (${auto.kind}) — a ${platform.label}, not the business.`;
  await prisma.suppressionEntry.upsert({
    where: { kind_value: { kind: "EMAIL", value: recipient } },
    create: { kind: "EMAIL", value: recipient, reason: reason.slice(0, 500) },
    update: { reason: reason.slice(0, 500) },
  });
  await prisma.contact.updateMany({ where: { kind: "EMAIL", value: { equals: recipient, mode: "insensitive" } }, data: { isSuppressed: true } });
  await prisma.outreachThread.update({
    where: { id: thread.id },
    data: { status: "CLOSED", nextFollowUpAt: null },
  });
  if (thread.lead) {
    await prisma.leadStatusHistory.create({
      data: {
        leadId: thread.lead.id, fromStatus: thread.lead.status, toStatus: thread.lead.status,
        note: `${reason} ${recipient} suppressed and the thread closed. The business still needs a real contact — try the owner's own address, phone or a social profile.`.slice(0, 1000),
      },
    });
  }
  logger.warn({ threadId: thread.id, recipient, platform: platform.domain }, "auto-reply from a third-party platform — address suppressed, thread closed");
};

/**
 * How a failed scheduled send is handled.
 *
 * The distinction matters: a suppressed contact must never be retried, but a
 * mailbox that was briefly unreachable — or a WhatsApp socket reconnecting —
 * must not silently cost the lead its whole follow-up sequence. Cancelling on
 * every failure is what the first version of this did, and it meant one flaky
 * minute quietly ended outreach to that company for good.
 */
const TRANSIENT_PATTERNS = [
  /not connected/i,
  /timed?\s?-?\s?out/i,
  /econn|enotfound|eai_again|epipe|etimedout/i,
  /socket|network|unreachable/i,
  /temporar|try again|rate.?limit|too many/i,
  /\b4\.\d\.\d\b/, // SMTP 4.x.x — transient by definition
];

/** Give up retrying a thread that has been stuck this long; something is wrong. */
const RETRY_WINDOW_MS = 14 * DAY_MS;
const RETRY_GAP_MS = 60 * 60 * 1000;

/**
 * When to try this thread again after a failed send, or null to stop trying.
 * @param {string} error the failure message from the sender
 * @param {Date|null} lastOutboundAt when we last successfully sent on this thread
 */
export const retryAfterFailure = (error, lastOutboundAt) => {
  const transient = TRANSIENT_PATTERNS.some((re) => re.test(String(error || "")));
  if (!transient) return null;
  // Bounded so an unpaired device or a dead mailbox cannot retry forever.
  const since = lastOutboundAt ? Date.now() - new Date(lastOutboundAt).getTime() : 0;
  if (since > RETRY_WINDOW_MS) return null;
  return new Date(Date.now() + RETRY_GAP_MS);
};

/**
 * How many follow-ups may go out in this pass. The mailbox's daily cap is a
 * ceiling on everything it sends, not just campaign first-touches: follow-ups
 * already counted towards it but never checked it, so a day with 40 chases due
 * plus a running campaign sent 70+ from a mailbox capped at 40.
 */
export const followUpRoom = ({ cap, sentToday, batch = 20 }) =>
  Math.max(0, Math.min(batch, cap - sentToday));

/** The campaign that sent a lead its opener on this channel — its calendar governs the chase. */
const CHASE_CAMPAIGN = (stateField, processedField) => ({
  where: { [stateField]: "SENT" },
  orderBy: { [processedField]: "desc" },
  take: 1,
  select: { campaign: { select: { mode: true, sendDays: true, windowStart: true, windowEnd: true, tzOffsetMinutes: true } } },
});

/** Send every follow-up that has come due. Respects the account toggle and the daily cap. */
export const processDueFollowUps = async ({ account, force = false }) => {
  if (!account.autoFollowUp && !force) return { sent: 0, skipped: "auto follow-up disabled" };
  // Lazily imported: campaigns.js imports this module.
  const { DAILY_EMAIL_CAP, sentTodayCount, mayChaseNow, openerReserve } = await import("./campaigns.js");
  const { warmupDailyCap } = await import("./deliverability.js");
  // Today's first touches are served first; chases get what is left.
  const room = followUpRoom({
    cap: Math.min(DAILY_EMAIL_CAP, warmupDailyCap(account)) - (await openerReserve(account)),
    sentToday: await sentTodayCount("EMAIL", account.id),
  });
  // Nothing is dropped: an unsent chase stays due and goes on the next pass
  // with room, oldest first, so a busy day delays a sequence rather than
  // reordering it. The same holds outside the opener's send window.
  if (!room) return { sent: 0, skipped: "daily cap reached" };
  const candidates = await prisma.outreachThread.findMany({
    where: {
      accountId: account.id,
      status: "AWAITING_REPLY",
      nextFollowUpAt: { not: null, lte: new Date() },
      followUpsSent: { lt: account.maxFollowUps },
      // A MANUAL lead is chased by a person, not by this loop. Left out here
      // rather than refused at the gate, so its due date survives untouched
      // and the chase resumes if the lead is ever switched back to AUTO.
      lead: { sendMode: "AUTO" },
    },
    orderBy: { nextFollowUpAt: "asc" },
    take: room * 5,
    include: { lead: { select: { campaignRecipients: CHASE_CAMPAIGN("emailState", "emailProcessedAt") } } },
  });
  const due = candidates.filter((t) => mayChaseNow(t.lead?.campaignRecipients?.[0]?.campaign)).slice(0, room);
  if (!due.length && candidates.length) return { sent: 0, skipped: "outside the send window" };
  let sent = 0;
  for (const thread of due) {
    const res = await sendFollowUp({ account, threadId: thread.id, automated: true });
    if (res.ok) sent += 1;
    else {
      const nextFollowUpAt = retryAfterFailure(res.error, thread.lastOutboundAt);
      await prisma.outreachThread.update({ where: { id: thread.id }, data: { nextFollowUpAt } });
      logger.warn(
        { threadId: thread.id, msg: res.error, retryAt: nextFollowUpAt },
        nextFollowUpAt ? "scheduled follow-up deferred" : "scheduled follow-up cancelled",
      );
    }
  }
  return { sent, due: due.length };
};

/**
 * The WhatsApp twin of processDueFollowUps.
 *
 * Kept separate rather than generalised because the two channels genuinely
 * differ: email chases are matched to a mailbox by `accountId` and can be sent
 * through any relay, while WhatsApp chases can only leave through the one
 * paired device that opened the thread — and only while that device's socket is
 * actually connected. Sending into a dead socket would burn the follow-up.
 */
export const processDueWhatsAppFollowUps = async ({ device, force = false }) => {
  if (!device.autoFollowUp && !force) return { sent: 0, skipped: "auto follow-up disabled" };
  if (device.status !== "CONNECTED") return { sent: 0, skipped: `device is ${device.status.toLowerCase()}` };

  const { mayChaseNow } = await import("./campaigns.js");
  const candidates = await prisma.outreachThread.findMany({
    where: {
      waAccountId: device.id,
      channel: "WHATSAPP",
      status: "AWAITING_REPLY",
      nextFollowUpAt: { not: null, lte: new Date() },
      followUpsSent: { lt: device.maxFollowUps },
      lead: { sendMode: "AUTO" },
    },
    orderBy: { nextFollowUpAt: "asc" },
    take: 100,
    include: { lead: { select: { campaignRecipients: CHASE_CAMPAIGN("waState", "waProcessedAt") } } },
  });
  const due = candidates.filter((t) => mayChaseNow(t.lead?.campaignRecipients?.[0]?.campaign)).slice(0, 20);
  let sent = 0;
  for (const thread of due) {
    const res = await sendWhatsAppFollowUp({ device, threadId: thread.id, automated: true });
    if (res.ok) sent += 1;
    else {
      const nextFollowUpAt = retryAfterFailure(res.error, thread.lastOutboundAt);
      await prisma.outreachThread.update({ where: { id: thread.id }, data: { nextFollowUpAt } });
      logger.warn(
        { threadId: thread.id, msg: res.error, retryAt: nextFollowUpAt },
        nextFollowUpAt ? "scheduled WhatsApp follow-up deferred" : "scheduled WhatsApp follow-up cancelled",
      );
    }
  }
  return { sent, due: due.length };
};

/**
 * One pass of the outreach automation across every channel: pull replies first
 * (so a thread that was answered an hour ago never gets a follow-up), then send
 * what is due. One failing mailbox or device never stops the rest.
 *
 * WhatsApp needs no reply-pulling step — its socket pushes incoming messages
 * into handleIncoming the moment they land, so by the time this runs the
 * replied threads have already had their follow-ups cancelled.
 */
export const runOutreachMaintenance = async () => {
  const [accounts, devices] = await Promise.all([listAccounts(), listWhatsAppAccounts()]);
  if (!accounts.length && !devices.length) return { skipped: "no email account or WhatsApp device connected" };

  const perAccount = [];
  let replies = 0;
  let bounces = 0;
  let sent = 0;
  for (const account of accounts) {
    const sync = await syncReplies({ account });
    replies += sync.replies || 0;
    bounces += sync.bounces || 0;
    const followUps = sync.error ? { sent: 0, skipped: "sync failed" } : await processDueFollowUps({ account });
    sent += followUps.sent || 0;
    perAccount.push({ channel: "EMAIL", accountId: account.id, email: account.email, sync, followUps });
  }

  let whatsappSent = 0;
  for (const device of devices) {
    const followUps = await processDueWhatsAppFollowUps({ device }).catch((err) => {
      logger.warn({ deviceId: device.id, msg: err.message }, "WhatsApp follow-up pass failed");
      return { sent: 0, error: err.message };
    });
    whatsappSent += followUps.sent || 0;
    perAccount.push({ channel: "WHATSAPP", accountId: device.id, label: device.label, followUps });
  }

  return {
    accounts: accounts.length,
    devices: devices.length,
    replies,
    bounces,
    followUpsSent: sent + whatsappSent,
    emailFollowUps: sent,
    whatsappFollowUps: whatsappSent,
    perAccount,
  };
};

// ─── Inbox: what actually needs a human today ────────────────────────────────

/**
 * A thread carries just enough of its lead to render a row without a second
 * round-trip: who it is, how hot, and the last thing either side said.
 */
// ─── History ────────────────────────────────────────────────────────────────

/**
 * Every message, both channels, both directions, newest first.
 *
 * The Inbox answers "what needs me now" and collapses a conversation to its
 * latest line. This is the other question — "what went out, and who sent it" —
 * and so it is a log of individual messages rather than of threads: a lane that
 * sent forty emails yesterday is forty rows here and one row there.
 *
 * `sentById` present means a person clicked send; absent with a name means the
 * automation, which names the lane or product it belongs to.
 */
const HISTORY_SELECT = {
  id: true, threadId: true, direction: true, kind: true,
  subject: true, body: true, sentAt: true, receivedAt: true, createdAt: true,
  fromAddress: true, bounceType: true, bounceCode: true,
  sentById: true, sentByName: true,
  sentBy: { select: { id: true, name: true, email: true } },
  thread: {
    select: {
      id: true, channel: true, recipientEmail: true, subject: true, status: true,
      followUpsSent: true, nextFollowUpAt: true, repliedAt: true, lastOutboundAt: true,
      account: { select: { id: true, email: true, displayName: true } },
      waAccount: { select: { id: true, label: true, phoneNumber: true } },
      lead: {
        select: {
          id: true, score: true, status: true, primaryOpportunity: true,
          company: { select: { name: true, city: true, countryCode: true } },
          discoveryRun: { select: { promotedProduct: { select: { id: true, name: true } } } },
        },
      },
    },
  },
};

/** The instant a message happened, whichever direction it went. */
const messageAt = (m) => m.sentAt || m.receivedAt || m.createdAt;

/**
 * One row as the history renders it: who, what, when, and enough of the thread
 * to open the conversation without a second request.
 */
export const toHistoryRow = (m) => ({
  id: m.id,
  threadId: m.threadId,
  channel: m.thread?.channel || "EMAIL",
  direction: m.direction,
  kind: m.kind,
  subject: m.subject,
  body: m.body,
  at: messageAt(m),
  fromAddress: m.fromAddress,
  bounce: m.bounceCode ? { type: m.bounceType, code: m.bounceCode } : null,
  // Outbound only. An inbound message came from the lead, and saying "sent by
  // nobody" about their reply would be nonsense.
  sentBy: m.direction === "OUTBOUND"
    ? {
        type: m.sentById ? "PERSON" : "AUTOMATION",
        name: m.sentBy?.name || m.sentBy?.email || m.sentByName || "Automated",
        id: m.sentById || null,
      }
    : null,
  sender: m.thread?.account
    ? { kind: "EMAIL", label: m.thread.account.email }
    : m.thread?.waAccount
      ? { kind: "WHATSAPP", label: m.thread.waAccount.label, phoneNumber: m.thread.waAccount.phoneNumber }
      : null,
  recipient: m.thread?.recipientEmail || null,
  lead: m.thread?.lead
    ? {
        id: m.thread.lead.id, score: m.thread.lead.score, status: m.thread.lead.status,
        company: m.thread.lead.company?.name || "Unknown company",
        city: m.thread.lead.company?.city || null,
        countryCode: m.thread.lead.company?.countryCode || null,
        product: m.thread.lead.discoveryRun?.promotedProduct?.name || null,
      }
    : null,
  thread: m.thread
    ? {
        id: m.thread.id, status: m.thread.status, subject: m.thread.subject,
        followUpsSent: m.thread.followUpsSent, repliedAt: m.thread.repliedAt,
      }
    : null,
});

/**
 * How many messages went each way, per local day.
 *
 * Grouped in SQL rather than in JS because the whole point is to cover a long
 * window cheaply — a month of history is three hundred rows to the database and
 * would be thirty thousand objects here. The day boundary follows the viewer's
 * own offset, so "today" means their today.
 */
export const dailyMessageCounts = async ({ days = 14, tzOffsetMinutes = 0 } = {}) => {
  const span = Math.max(1, Math.min(90, Math.round(days)));
  // Cast to int explicitly below: the driver binds a JS number as bigint, and
  // `make_interval(mins => bigint)` is not a function Postgres has.
  const offset = Math.max(-720, Math.min(840, Math.round(tzOffsetMinutes)));
  const since = new Date(Date.now() - span * 86_400_000);

  const rows = await prisma.$queryRaw`
    SELECT to_char(
             date_trunc('day', COALESCE(m."sentAt", m."receivedAt", m."createdAt") + make_interval(mins => (${offset})::int)),
             'YYYY-MM-DD') AS day,
           t."channel"::text AS channel,
           m."direction"::text AS direction,
           COUNT(*)::int AS count
    FROM "OutreachMessage" m
    JOIN "OutreachThread" t ON t."id" = m."threadId"
    WHERE COALESCE(m."sentAt", m."receivedAt", m."createdAt") >= ${since}
    GROUP BY 1, 2, 3
    ORDER BY 1 DESC`;

  // Every day in the window appears, including the quiet ones — a gap in a bar
  // chart has to mean "nothing sent", not "no row for that date".
  const byDay = new Map();
  for (let i = 0; i < span; i += 1) {
    const d = new Date(Date.now() + offset * 60_000 - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    byDay.set(key, { day: key, emailSent: 0, whatsappSent: 0, replies: 0, total: 0 });
  }
  for (const r of rows) {
    const bucket = byDay.get(r.day) || { day: r.day, emailSent: 0, whatsappSent: 0, replies: 0, total: 0 };
    if (r.direction === "OUTBOUND") {
      if (r.channel === "WHATSAPP") bucket.whatsappSent += r.count;
      else bucket.emailSent += r.count;
      bucket.total += r.count;
    } else {
      bucket.replies += r.count;
    }
    byDay.set(r.day, bucket);
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
};

/**
 * The history page: a filtered page of messages, the totals for the filter, and
 * the daily series the header charts.
 */
export const messageHistory = async ({
  channel = null, direction = null, kind = null, sentBy = null,
  accountId = null, leadId = null, productId = null, search = null,
  days = null, page = 1, perPage = 50, tzOffsetMinutes = 0,
} = {}) => {
  const take = Math.max(1, Math.min(200, Math.round(perPage)));
  const skip = Math.max(0, (Math.max(1, Math.round(page)) - 1) * take);
  const term = String(search || "").trim();

  const where = {
    ...(direction ? { direction } : {}),
    ...(kind ? { kind } : {}),
    // "Who" is a property of the row, not of the mailbox: two people share one
    // inbox, and the automation shares it with them.
    ...(sentBy === "PERSON" ? { direction: "OUTBOUND", sentById: { not: null } } : {}),
    ...(sentBy === "AUTOMATION" ? { direction: "OUTBOUND", sentById: null } : {}),
    ...(days ? { createdAt: { gte: new Date(Date.now() - Math.max(1, days) * 86_400_000) } } : {}),
    thread: {
      ...(channel ? { channel } : {}),
      ...(accountId ? { OR: [{ accountId }, { waAccountId: accountId }] } : {}),
      ...(leadId ? { leadId } : {}),
      ...(productId ? { lead: { discoveryRun: { promotedProductId: productId } } } : {}),
      ...(term
        ? {
            OR: [
              { recipientEmail: { contains: term, mode: "insensitive" } },
              { lead: { company: { name: { contains: term, mode: "insensitive" } } } },
            ],
          }
        : {}),
    },
  };

  const [messages, total, daily] = await Promise.all([
    prisma.outreachMessage.findMany({
      where, orderBy: [{ createdAt: "desc" }], skip, take, select: HISTORY_SELECT,
    }),
    prisma.outreachMessage.count({ where }),
    dailyMessageCounts({ days: 14, tzOffsetMinutes }),
  ]);

  return {
    messages: messages.map(toHistoryRow),
    page: Math.max(1, Math.round(page)), perPage: take, total,
    hasMore: skip + messages.length < total,
    daily,
    today: daily[0] || { day: null, emailSent: 0, whatsappSent: 0, replies: 0, total: 0 },
  };
};

const INBOX_SELECT = {
  id: true,
  leadId: true,
  channel: true,
  recipientEmail: true,
  subject: true,
  status: true,
  lastOutboundAt: true,
  repliedAt: true,
  followUpsSent: true,
  nextFollowUpAt: true,
  updatedAt: true,
  // Who opened the conversation. The snapshot is the fallback for a thread
  // whose owner has since been deleted, and for one sent before attribution.
  startedById: true,
  startedByName: true,
  startedBy: { select: { id: true, name: true, email: true } },
  account: { select: { email: true } },
  waAccount: { select: { label: true } },
  lead: {
    select: {
      id: true,
      score: true,
      status: true,
      primaryOpportunity: true,
      company: { select: { name: true, city: true, countryCode: true } },
    },
  },
  messages: {
    orderBy: { createdAt: "desc" },
    take: 1,
    select: {
      direction: true, kind: true, body: true, subject: true, createdAt: true,
      sentByName: true, sentBy: { select: { id: true, name: true, email: true } },
    },
  },
};

/**
 * Where a thread belongs in the day's work.
 *
 * Derived rather than stored, because every input already exists and a stored
 * bucket would be one more thing that can go stale. The order matters: a thread
 * is tested against these top to bottom and takes the first that fits.
 *
 *   replied → they answered and nobody has decided anything yet. Yours to act on.
 *   due     → the chase is scheduled for now or earlier.
 *   waiting → sent, chase is booked for later. Nothing to do.
 *   silent  → every chase spent, still nothing. Needs a different angle, not another email.
 *   closed  → done with, one way or another.
 */
export const bucketFor = (thread, now = new Date()) => {
  if (thread.status === "REPLIED") {
    // Once a human has judged the lead the reply is no longer an open question.
    return thread.lead?.status === "REPLIED" ? "replied" : "closed";
  }
  if (thread.status === "BOUNCED" || thread.status === "CLOSED") return "closed";
  if (thread.nextFollowUpAt && thread.nextFollowUpAt <= now) return "due";
  if (thread.nextFollowUpAt) return "waiting";
  return thread.followUpsSent > 0 ? "silent" : "waiting";
};

const BUCKET_ORDER = ["replied", "due", "waiting", "silent", "closed"];

/**
 * Everything the Inbox screen renders, in one query.
 *
 * Sorted so the most valuable unanswered thing is first: replies before chases,
 * then by lead score. A 500-thread ceiling keeps this a single fast read — this
 * is a working queue, not an archive, and anything past that is in All leads.
 */
/**
 * The whole conversation, newest first — what a product's Outreach tab shows
 * under each contacted lead. The inbox itself only needs the latest message.
 */
const CONVERSATION_MESSAGES = {
  orderBy: { createdAt: "desc" },
  select: {
    id: true, direction: true, kind: true, subject: true, body: true,
    sentAt: true, receivedAt: true, createdAt: true, fromAddress: true,
    sentByName: true, sentBy: { select: { id: true, name: true, email: true } },
  },
};

export const outreachInbox = async ({ channel = null, bucket = null, productId = null, withMessages = false } = {}) => {
  const threads = await prisma.outreachThread.findMany({
    where: {
      ...(channel ? { channel } : {}),
      // A product's own conversations: every thread on a lead one of its runs found.
      ...(productId ? { lead: { discoveryRun: { promotedProductId: productId } } } : {}),
    },
    orderBy: { updatedAt: "desc" },
    take: 500,
    select: withMessages ? { ...INBOX_SELECT, messages: CONVERSATION_MESSAGES } : INBOX_SELECT,
  });

  const now = new Date();
  const withBucket = threads.map((t) => ({ ...t, bucket: bucketFor(t, now) }));

  const counts = Object.fromEntries(BUCKET_ORDER.map((b) => [b, 0]));
  for (const t of withBucket) counts[t.bucket] += 1;

  const visible = (bucket ? withBucket.filter((t) => t.bucket === bucket) : withBucket).sort((a, b) => {
    const rank = BUCKET_ORDER.indexOf(a.bucket) - BUCKET_ORDER.indexOf(b.bucket);
    if (rank !== 0) return rank;
    if (a.bucket === "replied") return (b.repliedAt?.getTime() || 0) - (a.repliedAt?.getTime() || 0);
    if (a.bucket === "due") return (a.nextFollowUpAt?.getTime() || 0) - (b.nextFollowUpAt?.getTime() || 0);
    return (b.lead?.score || 0) - (a.lead?.score || 0);
  });

  // Whether any automation is actually armed. Without this the UI cannot tell
  // "nothing is due" from "nothing will ever be sent because it is all off".
  const [autoEmail, autoWhatsApp, connectedDevices] = await Promise.all([
    prisma.emailAccount.count({ where: { ...ACTIVE, autoFollowUp: true } }),
    prisma.whatsAppAccount.count({ where: { autoFollowUp: true, status: "CONNECTED" } }),
    prisma.whatsAppAccount.count({ where: { status: "CONNECTED" } }),
  ]);

  return {
    counts,
    threads: visible,
    automation: {
      emailAccountsAutoFollowUp: autoEmail,
      whatsappDevicesAutoFollowUp: autoWhatsApp,
      whatsappDevicesConnected: connectedDevices,
    },
  };
};
