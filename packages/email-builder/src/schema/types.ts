/**
 * Block Attribute Schema System
 *
 * Defines the shape of the property panel for each block type.
 * A single schema definition (~50 lines) replaces a renderer + controls component (~350 lines).
 */

/**
 * Supported field types for the property panel.
 */
export type FieldType =
	| 'text'
	/** Text input plus the "missing alt text" nudge (image alt fields) */
	| 'altText'
	| 'textarea'
	| 'richtext'
	| 'number'
	| 'slider'
	| 'color'
	| 'select'
	| 'toggle'
	| 'url'
	| 'image'
	| 'align'
	| 'spacing'
	| 'margin'
	| 'gradient'
	| 'array'
	| 'condition'
	| 'repeat'
	| 'fontFamily'
	/** Custom per-column widths of a columns Block (`columnWidths`) */
	| 'columnWidths'
	/** The columns a table Block hides on mobile (`hideOnMobileColumns`) */
	| 'hiddenColumns'
	/** One colour of every column; the key is `columnStyles.<property>` */
	| 'columnColor';

/**
 * A single property field in the panel.
 * Maps to `block.content[key]` for reads/writes.
 */
export interface PropertyField {
	/** Key path into block.content (e.g. 'text', 'backgroundColor') */
	key: string;
	/** Display label */
	label: string;
	/** Field renderer type */
	type: FieldType;

	// --- Type-specific options ---

	/** Minimum value (number/slider) */
	min?: number;
	/** Maximum value (number/slider) */
	max?: number;
	/** Step increment (number/slider) */
	step?: number;
	/** Unit label (e.g. 'px', '%') */
	unit?: string;
	/** Options for 'select' fields. The help text shows below the field while its option is chosen. */
	options?: { label: string; value: string | number | boolean; helpText?: string }[];
	/** Alignment options for 'align' fields (defaults to left/center/right) */
	alignOptions?: ('left' | 'center' | 'right' | 'justify' | 'full')[];
	/**
	 * Item kind for primitive 'array' fields whose values are NOT objects.
	 * - `'string'`   → the array is `string[]` (e.g. list items, table headers).
	 * - `'string[]'` → the array is `string[][]` (e.g. table rows).
	 * When set, the array editor uses primitive inputs and appends a primitive
	 * value on "Add item"; `itemSchema`/`itemDefault` are for OBJECT arrays only
	 * and must not be combined with `itemType`.
	 */
	itemType?: 'string' | 'string[]';
	/** Sub-field schema for OBJECT 'array' items */
	itemSchema?: PropertyField[];
	/** Factory for new OBJECT array items */
	itemDefault?: () => Record<string, unknown>;
	/** Conditional visibility — only show this field when another field matches a value */
	showWhen?: { key: string; value: unknown };
	/**
	 * For an 'image' field that holds a `srcset`: what a picked picture's address
	 * is followed by. Such a field may list several addresses.
	 */
	descriptor?: string;
	/** Placeholder text */
	placeholder?: string;
	/** Help text shown below the field */
	helpText?: string;
	/** Show this field in the floating toolbar */
	toolbar?: boolean;
}

/**
 * A group of related fields shown as a collapsible section.
 */
export interface PropertyGroup {
	/** Section heading */
	label: string;
	/** A key of the icon map in `groupIcons.ts`, such as `Move` (optional) */
	icon?: string;
	/** Default collapsed state */
	collapsed?: boolean;
	/** Fields in this group */
	fields: PropertyField[];
}

/**
 * Complete schema for a block type's property panel.
 */
export interface BlockAttributeSchema {
	/** Block type identifier (must match BlockType) */
	type: string;
	/** Display label */
	label: string;
	/** Property groups (rendered as collapsible sections) */
	groups: PropertyGroup[];
	/** Field keys to show in toolbar (alternative to marking individual fields) */
	toolbarFields?: string[];
}
