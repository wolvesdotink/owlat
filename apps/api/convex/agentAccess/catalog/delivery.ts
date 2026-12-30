import type { AreaCatalog } from './types';

export const DELIVERY_CATALOG: AreaCatalog = {
	'domains/domains:listByOrganization': {
		summary: 'List the sending domains with their DNS records and verification state.',
	},
	'domains/domains:getInboundMailConfig': {
		summary: 'Read the host name a domain must name in its MX record to receive mail here.',
	},
	'domains/domains:create': {
		summary:
			'Add a sending domain. The answer of domains.list_by_organization holds the DNS records to publish.',
	},
	'domains/domains:remove': { summary: 'Remove a sending domain.' },
	'domains/domains:regenerateDnsRecords': {
		summary: 'Register a domain again and build its DNS records anew.',
	},
	'domains/domains:setDmarcPolicy': { summary: 'Set the DMARC policy of a domain.' },
	'domains/domains:setReceivingMode': {
		summary: 'Choose whether Owlat or an external provider receives the mail of a domain.',
	},
	'domains/dnsVerification:verifyDomain': {
		summary: 'Check the DNS records of a domain now and store the result.',
	},
	'domains/dnsVerification:checkExternalReceivingMx': {
		summary: 'Look up which provider receives the mail of a domain.',
		isReadOnly: true,
	},
	'domains/dnsVerification:checkReceivingReverseDns': {
		summary: 'Check the reverse DNS of the receiving mail host.',
		isReadOnly: true,
	},
	'domains/setupLookups:checkZoneExists': {
		summary: 'Check whether a domain exists in public DNS.',
		isReadOnly: true,
	},
	'domains/setupLookups:suggestMergedSpf': {
		summary: 'Suggest one SPF record that merges the published one with what Owlat needs.',
		isReadOnly: true,
	},
	'domains/streamSubdomainWizard:getStreamSubdomainPlan': {
		summary: 'Plan separate subdomains for campaign and transactional mail.',
	},
	'domains/returnPath:setReturnPathHost': { summary: 'Set the return-path host of a domain.' },
	'domains/relayConfirmation:confirmRelayDomain': {
		summary: 'Record whether a domain is verified at a relay provider.',
	},
	'domains/mandrillRelayQueries:listIdentities': {
		summary: 'List the domains registered at Mandrill with the DNS records to publish.',
	},
	'domains/dkimEd25519:addKey': { summary: 'Add an Ed25519 DKIM key to a domain.' },
	'domains/dkimEd25519:removeKey': { summary: 'Remove the Ed25519 DKIM key of a domain.' },
	'domains/dmarcReports:getDomainReporting': {
		summary: 'Read how DMARC reporting is set up for a domain.',
	},
	'domains/dmarcReports:getDomainSummary': { summary: 'Summarize the DMARC reports of a domain.' },
	'domains/tlsReports:getTlsReportSummary': {
		summary: 'Summarize the TLS reports of the last 30 days.',
	},
	'domains/mtaSts:getMtaStsGuidance': { summary: 'Read the DNS records MTA-STS needs.' },
	'domains/mtaStsVerify:verifyReceivingMtaSts': {
		summary: 'Check that the MTA-STS policy of a domain is published.',
		isReadOnly: true,
	},
	'domains/trackingDomains:listTrackingDomains': {
		summary: 'List the tracking domains with their DNS target and state.',
	},
	'domains/trackingDomains:addTrackingDomain': {
		summary: 'Add a tracking domain for links and opens.',
	},
	'domains/trackingDomains:verifyTrackingDomain': {
		summary: 'Check the DNS record of a tracking domain.',
	},
	'domains/trackingDomains:removeTrackingDomain': { summary: 'Remove a tracking domain.' },
	'domains/yahooCfl:getGuide': {
		summary: 'Read the steps and state of the Yahoo complaint feedback loop for a domain.',
	},
	'domains/yahooCfl:submitEnrollment': {
		summary: 'Record that the Yahoo feedback form was submitted for a domain.',
	},
	'domains/yahooCfl:confirmEnrollment': {
		summary: 'Record that Yahoo confirmed the enrollment of a domain.',
	},
	'domains/yahooCfl:resetEnrollment': { summary: 'Start the Yahoo enrollment of a domain over.' },
	'delivery/status:getStatus': {
		summary: 'Read which parts of the sending setup are configured, as yes or no.',
	},
	'delivery/status:getProviderFeedbackStatus': {
		summary: 'Read whether bounces and complaints of a transport reach Owlat.',
	},
	'delivery/status:getTransportSummary': {
		summary: 'Read which provider sends mail and whether it can send now.',
	},
	'delivery/statusActions:sendTest': {
		summary: 'Send a test email to one address through the active provider.',
	},
	'delivery/checklist:getCenter': {
		summary: 'Read the deliverability checklist: every check, its state and how to fix it.',
	},
	'delivery/checklistVerification:verifyNow': {
		summary: 'Run one check of the deliverability checklist now.',
	},
	'delivery/checklistLoopback:start': {
		summary: 'Send a test email back to this server to check a domain.',
	},
	'delivery/checklistAlertChannels:getChannels': {
		summary: 'Read where deliverability alerts are sent.',
	},
	'delivery/checklistAlertTest:sendTestAlert': {
		summary: 'Send a test alert to every alert channel.',
	},
	'delivery/checklistAlertTest:getTestWebhookResults': {
		summary: 'Read how the webhook deliveries of a test alert went.',
	},
	'delivery/checklistAlertManagement:acknowledge': {
		summary: 'Acknowledge a deliverability alert.',
	},
	'delivery/checklistAlertManagement:resolve': { summary: 'Resolve a deliverability alert.' },
	'delivery/alignmentPreflight:getAlignmentReadiness': {
		summary: 'Read whether SPF, DKIM and DMARC align for a domain.',
	},
	'delivery/alignmentPreflight:getAlignmentArms': {
		summary: 'Read the published SPF and DKIM facts of each way a domain sends.',
	},
	'delivery/alignmentPreflightGather:checkAlignmentNow': {
		summary: 'Check the alignment of a domain now.',
	},
	'delivery/dnsblAccess:get': {
		summary: 'Read whether blocklist lookups work and whether a Spamhaus key is stored.',
		isReadOnly: true,
	},
	'delivery/dnsblAccess:setSpamhausKey': {
		summary: 'Store the Spamhaus query key, or remove it with null.',
		secretArgs: ['key'],
	},
	'delivery/fallbackProvider:setFallbackProvider': {
		summary: 'Choose the provider that takes over when the first one fails, or null for none.',
	},
	'delivery/providerRoutes:listRoutes': {
		summary: 'List which provider sends which kind of mail.',
	},
	'delivery/providerRoutes:listTransportCatalog': {
		summary: 'List the providers of this build and whether each one is ready.',
	},
	'delivery/providerRoutes:listIpPools': { summary: 'List the IP pools a route can name.' },
	'delivery/providerRoutes:setRoute': {
		summary: 'Set how one kind of mail is sent: which providers, their weights and the fallback.',
	},
	'delivery/providerRoutes:removeRoute': {
		summary: 'Remove the route of one kind of mail, so the default provider sends it.',
	},
	'delivery/providerRouteRelays:listRelayDomainIdentities': {
		summary: 'List the domains registered at relay providers.',
	},
	'delivery/relayLimitSettings:list': { summary: 'List the send limits of each relay.' },
	'delivery/relayLimitSettings:update': { summary: 'Set the send limits of a relay.' },
	'delivery/relayReturnPath:getReturnPathReadiness': {
		summary: 'Read whether bounces of relay mail come back to Owlat.',
	},
	'delivery/ipPools:checkAddress': {
		summary: 'Check one IP address for sending: reverse DNS and blocklists.',
		isReadOnly: true,
	},
	'delivery/ipPools:checkSpf': {
		summary: 'Check whether SPF allows the given IP addresses.',
		isReadOnly: true,
	},
	'delivery/ipPools:refresh': { summary: 'Refresh the state of the sending IP addresses.' },
	'delivery/ipv6Setup:checkAddress': {
		summary: 'Check one IPv6 address for sending.',
		isReadOnly: true,
	},
	'delivery/observabilityStatus:get': {
		summary: 'Read whether inbox placement and reputation sources are connected.',
	},
	'delivery/rampControlQueries:getRampControls': {
		summary: 'Read how much mail this server sends itself and how much a relay sends.',
	},
	'delivery/rampControlQueries:hasRampStarted': {
		summary: 'Tell whether the move from a relay to this server has started.',
	},
	'delivery/rampControlQueries:listCellDecisions': {
		summary: 'List the past decisions about one stream and mailbox provider.',
	},
	'delivery/rampControlQueries:listRampAdminNotices': {
		summary: 'List the notices about streams that moved back to the relay.',
	},
	'delivery/rampControls:setStreamPreset': {
		summary: 'Choose how fast one stream moves to this server.',
	},
	'delivery/rampControls:setCellPause': {
		summary: 'Pause or resume the move of one stream and mailbox provider.',
	},
	'delivery/rampControls:pinCellShare': {
		summary: 'Cap the share this server sends for one stream and mailbox provider.',
	},
	'delivery/rampControls:forceAdvanceCellShare': {
		summary:
			'Set the share this server sends by hand, past the evidence. It can harm the sender reputation, so ask a person first.',
	},
	'delivery/rampEnrollment:enrollCell': {
		summary: 'Start the move of one stream and mailbox provider to this server.',
	},
	'delivery/rampPhasePromotion:promoteCellPhase': {
		summary: 'Allow one stream and mailbox provider the next larger share.',
	},
	'delivery/rampPhaseReset:resetCellPhase': {
		summary: 'Put one stream and mailbox provider back to a smaller share.',
	},
	'delivery/rampIndependence:getIndependenceSummary': {
		summary: 'Read how much mail still depends on a relay and whether it is safe to remove it.',
	},
	'campaigns/senders:list': { summary: 'List the addresses campaigns may be sent from.' },
	'campaigns/senders:create': { summary: 'Add an address campaigns may be sent from.' },
	'campaigns/senders:update': {
		summary: 'Change the name of a campaign sender, or turn it on or off.',
	},
	'campaigns/senders:setDefault': { summary: 'Make a campaign sender the default.' },
	'campaigns/senders:remove': { summary: 'Remove a campaign sender.' },
	'campaigns/sendingReadiness:getSendingReadiness': {
		summary: 'Read how much mail this server can send now.',
	},
	'transactional/sendCapSettings:get': {
		summary: 'Read the caps on transactional sends per recipient and per API key.',
	},
	'transactional/sendCapSettings:update': {
		summary: 'Set the caps on transactional sends per recipient and per API key.',
	},
	'transactional/sender:get': { summary: 'Read which address transactional mail is sent from.' },
	'transactional/sender:setInstanceSender': {
		summary: 'Set the address transactional mail is sent from, or null for the default sender.',
	},
	'transactional/sender:setTemplateSender': {
		summary: 'Set the sender of one transactional email.',
	},
	'transactional/sendOptions:setRecipientCapExempt': {
		summary: 'Exempt one transactional email from the cap per recipient.',
	},
};
