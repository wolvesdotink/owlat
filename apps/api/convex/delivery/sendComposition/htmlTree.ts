import type { DefaultTreeAdapterTypes } from 'parse5';

/** Send composition (module) — walking a parsed body. */

type Node = DefaultTreeAdapterTypes.Node;
export type Element = DefaultTreeAdapterTypes.Element;
export type ParentNode = DefaultTreeAdapterTypes.ParentNode;
export type CommentNode = DefaultTreeAdapterTypes.CommentNode;

/** Every node below `root`, in document order, `<template>` content included. */
export function nodesOf(root: ParentNode): Node[] {
	const found: Node[] = [];
	// An explicit stack: a stored body can nest deeper than the call stack.
	const pending: Node[] = [root];
	for (let node = pending.pop(); node; node = pending.pop()) {
		if (node !== root) found.push(node);
		if (!('childNodes' in node)) continue;
		const children = 'content' in node ? node.content.childNodes : node.childNodes;
		for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
	}
	return found;
}

/** Every element below `root`, in document order, `<template>` content included. */
export function elementsOf(root: ParentNode): Element[] {
	return nodesOf(root).filter((node): node is Element => 'tagName' in node);
}
