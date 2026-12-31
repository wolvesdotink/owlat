/** One function of the app an API key may run as an operation. */
export interface CatalogEntry {
	/** What it does, in one sentence. The agent chooses by it. */
	summary: string;
	/** An action that changes nothing. Queries always read and mutations always write. */
	isReadOnly?: true;
	/** Top-level arguments that carry a secret. Setting one also needs `secrets:write`. */
	secretArgs?: readonly string[];
	/** The answer holds addresses that can carry a secret, so only their origin is shown. */
	hidesUrls?: true;
}

/** `folder/module:function` to its entry. */
export type AreaCatalog = Readonly<Record<string, CatalogEntry>>;
