/**
 * Property-panel schemas by block type. Each block's Editor module carries its
 * own schema; the definitions are in ./definitions/*.
 */
import type { BlockType } from '../types';
import { editorModuleFor } from '../blocks';
import type { BlockAttributeSchema } from './types';

/**
 * Look up a schema by block type.
 */
export function getSchema(type: string): BlockAttributeSchema | undefined {
	return editorModuleFor(type as BlockType)?.schema;
}

// Re-export types
export type { BlockAttributeSchema, PropertyGroup, PropertyField, FieldType } from './types';

// Toolbar helpers
export { getToolbarFields } from './toolbar';
