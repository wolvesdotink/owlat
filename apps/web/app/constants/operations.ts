/** Batch sizes for bulk operations to stay within Convex transaction limits */
export const BATCH_SIZES = {
	CONTACTS_ADD_TO_LIST: 50,
	CONTACTS_REMOVE_FROM_LIST: 50,
	CONTACTS_DELETE: 25,
	/** Contacts per query of an export, well below what one Convex query may read. */
	CONTACTS_EXPORT: 500,
	/** The account CSV looks up property values and topics for every contact. */
	CONTACTS_EXPORT_WITH_TOPICS: 250,
} as const;
