'use node';

/**
 * Booking page — the invite mails.
 *
 * One action per booking event (booked, moved, cancelled) mails the guest and
 * the host, each with an iCalendar part: `METHOD:REQUEST` for a new or moved
 * meeting (same UID, higher SEQUENCE, so calendars update the event) and
 * `METHOD:CANCEL` for a cancellation. The guest's mail carries the cancel and
 * reschedule links when the event minted a manage token.
 *
 * Both go through the system mail transport (`maintenance/systemMail.ts`), whatever the
 * host's mailbox setup: it works for a member with no mailbox, with an external
 * mailbox, or with Postbox turned off, and it is the path every other
 * machine-generated mail takes. The guest's mail is From "<host> via Owlat"
 * with Reply-To set to the host, so a reply reaches them; the host's has
 * Reply-To set to the guest.
 *
 * Each job carries the calendar sequence its change wrote. Every change to a
 * booking (book, move, cancel) raises the sequence, so a job whose sequence
 * is no longer the booking's has been overtaken by a later change and sends
 * nothing: a confirmation still queued when the booking is cancelled must not
 * reach a calendar as a `REQUEST` after the `CANCEL`.
 *
 * While the host's mail limit is used up, the guest's mail is a job of its own
 * that runs later (`booking/inviteQueue.ts`). It sends nothing once the booking page
 * is off: its links would lead nowhere, and turning the page off is how an
 * operator stops a flood.
 *
 * A failed send is logged and not retried; the booking itself stands either
 * way, and the page told the guest it was booked.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction } from '../_generated/server';
import { escapeHtml } from '@owlat/shared/html';
import { buildEventICalendar } from '@owlat/shared/ical';
import { APP_LOCALE_BCP47, type AppLocale } from '@owlat/shared/appLocales';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import { attemptSystemEmail } from '../maintenance/systemMail';
import { systemSenderAddress } from '../lib/systemSender';
import { sanitizeEmailHeaderValue } from '../lib/inputGuards';
import { logWarn } from '../lib/runtimeLog';
import {
	inlineLink,
	inlineText,
	singleLine,
	type SystemEmailContent,
	type SystemEmailSection,
} from '../lib/systemEmails';
import { systemEmailLocale } from '../lib/systemEmailCopy';
import { BOOKING_EMAIL_COPY, type BookingEmailCopy, type BookingMailKind } from './emailCopy';
import { bookingManageUrl } from './model';

const kindValidator = v.union(
	v.literal('confirmed'),
	v.literal('rescheduled'),
	v.literal('cancelled')
);

/** A display name safe inside a quoted From phrase. */
function phrase(value: string): string {
	return value
		.replace(/[\r\n"\\<>]/g, '')
		.trim()
		.slice(0, 80);
}

/**
 * The From of both invite mails, or null when the install has no system
 * sender. The booking stands either way, so a missing sender skips the mails
 * with a logged reason rather than failing the booking.
 */
export function bookingInviteFrom(hostName: string): string | null {
	const address = systemSenderAddress();
	return address ? `"${phrase(hostName)} via Owlat" <${address}>` : null;
}

function formatWhen(start: number, end: number, locale: string, timeZone: string): string {
	const day = new Intl.DateTimeFormat(locale, {
		weekday: 'long',
		year: 'numeric',
		month: 'long',
		day: 'numeric',
		timeZone,
	}).format(start);
	const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone });
	return `${day}, ${time.format(start)} – ${time.format(end)}`;
}

/** The mail for one reader. */
export function bookingEmailContent(opts: {
	copy: BookingEmailCopy;
	lang: AppLocale;
	heading: string;
	intro: string;
	when: string;
	timeZone: string;
	location?: string;
	videoUrl?: string;
	guestLine?: string;
	note?: string;
	manageUrl?: string;
	isCancelled: boolean;
}): SystemEmailContent {
	const { copy, isCancelled } = opts;
	const heading = singleLine(opts.heading);
	const sections: SystemEmailSection[] = [
		{ kind: 'heading', text: heading },
		{ kind: 'subheading', text: singleLine(opts.intro) },
		{ kind: 'detail', label: copy.when, html: inlineText(opts.when) },
	];
	if (opts.location) {
		sections.push({ kind: 'detail', label: copy.where, html: inlineText(opts.location) });
	}
	if (opts.videoUrl && !isCancelled) {
		sections.push({ kind: 'detail', label: copy.videoLink, html: inlineLink(opts.videoUrl) });
	}
	if (opts.guestLine) {
		sections.push({ kind: 'detail', label: copy.guest, html: inlineText(opts.guestLine) });
	}
	if (opts.note) {
		// The one value with line breaks of its own: a guest's message.
		const lines = opts.note.split(/\r\n|\r|\n/).map(inlineText);
		sections.push({ kind: 'detail', label: copy.guestNote, html: lines.join('<br>') });
	}
	sections.push({
		kind: 'note',
		html: escapeHtml(
			copy.timeZoneNote(opts.timeZone) + (isCancelled ? '' : ` ${copy.calendarHint}`)
		),
	});
	if (opts.manageUrl && !isCancelled) {
		sections.push({
			kind: 'text',
			html: `${inlineLink(opts.manageUrl, copy.reschedule)} · ${inlineLink(opts.manageUrl, copy.cancel)}`,
		});
	}
	return { title: heading, lang: opts.lang, sections, footer: copy.footer };
}

export const send = internalAction({
	args: {
		bookingId: v.id('bookings'),
		kind: kindValidator,
		/** The `icalSequence` the change that queued this mail wrote. */
		sequence: v.number(),
		manageToken: v.optional(v.string()),
		/** Only this reader's mail, when the two go out apart. */
		reader: v.optional(v.union(v.literal('guest'), v.literal('host'))),
	},
	handler: async (ctx, args) => {
		const loaded = await ctx.runQuery(internal.booking.public.loadForEmail, {
			bookingId: args.bookingId,
		});
		if (!loaded) return;
		const { booking, host } = loaded;
		if (args.reader === 'guest' && !loaded.isPageLive) return;
		const kind: BookingMailKind = args.kind;
		const isCancelled = kind === 'cancelled';
		// Overtaken by a later change, which queued its own mail.
		if (booking.icalSequence !== args.sequence) return;
		if (isCancelled !== (booking.status === 'cancelled')) return;
		const now = new Date();
		const ics = buildEventICalendar({
			method: isCancelled ? 'CANCEL' : 'REQUEST',
			uid: booking.icalUid,
			sequence: booking.icalSequence,
			start: new Date(booking.startAt),
			end: new Date(booking.endAt),
			summary: booking.title,
			description: booking.guestNote,
			location: booking.location ?? booking.videoUrl,
			url: booking.videoUrl,
			organizer: { name: host.name, email: host.email },
			attendees: [{ name: booking.guestName, email: booking.guestEmail }],
			now,
		});
		const method = isCancelled ? 'CANCEL' : 'REQUEST';
		const attachments = [
			{
				filename: isCancelled ? 'cancel.ics' : 'invite.ics',
				contentType: `text/calendar; method=${method}; charset=utf-8`,
				contentBase64: Buffer.from(ics, 'utf-8').toString('base64'),
			},
		];
		const from = bookingInviteFrom(host.name);
		if (!from) {
			logWarn('[Booking] invite mails skipped: no system mail sender is configured', {
				bookingId: booking._id,
			});
			return;
		}

		// The guest, in the language their browser asked the page for.
		const guestLocale = systemEmailLocale(booking.guestLocale?.split('-')[0]);
		const guestCopy = BOOKING_EMAIL_COPY[guestLocale];
		const guestZone = booking.guestTimeZone ?? host.timeZone;
		const guestContent = bookingEmailContent({
			copy: guestCopy,
			lang: guestLocale,
			heading: guestCopy.guestHeading[kind],
			intro: guestCopy.guestIntro[kind](host.name),
			when: formatWhen(booking.startAt, booking.endAt, APP_LOCALE_BCP47[guestLocale], guestZone),
			timeZone: guestZone,
			location: booking.location,
			videoUrl: booking.videoUrl,
			manageUrl: args.manageToken ? bookingManageUrl(args.manageToken) : undefined,
			isCancelled,
		});

		// The host, in their profile language and their page's zone.
		const hostLocale = systemEmailLocale(host.locale);
		const hostCopy = BOOKING_EMAIL_COPY[hostLocale];
		const hostContent = bookingEmailContent({
			copy: hostCopy,
			lang: hostLocale,
			heading: hostCopy.hostHeading[kind],
			intro: hostCopy.hostIntro[kind](booking.guestName),
			when: formatWhen(booking.startAt, booking.endAt, APP_LOCALE_BCP47[hostLocale], host.timeZone),
			timeZone: host.timeZone,
			location: booking.location,
			videoUrl: booking.videoUrl,
			guestLine: `${booking.guestName} <${booking.guestEmail}>`,
			note: booking.guestNote,
			isCancelled,
		});

		const sends = [
			{
				to: booking.guestEmail,
				subject: guestCopy.guestSubject[kind](booking.title, host.name),
				content: guestContent,
				replyTo: host.email,
				reader: 'guest',
			},
			{
				to: host.email,
				subject: hostCopy.hostSubject[kind](booking.title, booking.guestName),
				content: hostContent,
				replyTo: booking.guestEmail,
				reader: 'host',
			},
		];
		for (const mail of sends) {
			if (args.reader && args.reader !== mail.reader) continue;
			const outcome = await attemptSystemEmail(ctx, {
				to: mail.to,
				from,
				// Title and names are free text: one header line, whatever they hold.
				subject: sanitizeEmailHeaderValue(mail.subject),
				content: mail.content,
				replyTo: mail.replyTo,
				attachments,
				idempotencyKey: `booking-${booking._id}-${booking.icalSequence}-${kind}-${mail.reader}`,
			});
			if (outcome.status === 'failed') {
				logWarn('[Booking] invite mail failed', {
					bookingId: booking._id,
					reader: mail.reader,
					to: redactEmailAddress(mail.to),
					errorCode: outcome.errorCode,
				});
			}
		}
	},
});
