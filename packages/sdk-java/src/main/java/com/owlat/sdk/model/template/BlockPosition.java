package com.owlat.sdk.model.template;

/**
 * Where a block goes. {@link #after} and {@link #before} name a neighbour,
 * {@link #inside} a block that holds blocks, {@link #at} a place at the top level.
 */
public class BlockPosition {

    private final String before;
    private final String after;
    private final String inside;
    private final Integer list;
    private final Integer index;

    private BlockPosition(String before, String after, String inside, Integer list, Integer index) {
        this.before = before;
        this.after = after;
        this.inside = inside;
        this.list = list;
        this.index = index;
    }

    public static BlockPosition before(String blockId) {
        return new BlockPosition(blockId, null, null, null, null);
    }

    public static BlockPosition after(String blockId) {
        return new BlockPosition(null, blockId, null, null, null);
    }

    /** At an index of the top level, counted from 0. */
    public static BlockPosition at(int index) {
        return new BlockPosition(null, null, null, null, index);
    }

    /**
     * At the end of a list in a {@code columns}, {@code container}, {@code hero}
     * or {@code accordion} block.
     *
     * @param list which column or accordion section, counted from 0; 0 for the others
     */
    public static BlockPosition inside(String blockId, int list) {
        return new BlockPosition(null, null, blockId, list, null);
    }

    /** {@link #inside(String, int)} at an index of that list, counted from 0. */
    public static BlockPosition inside(String blockId, int list, int index) {
        return new BlockPosition(null, null, blockId, list, index);
    }

    public String getBefore() {
        return before;
    }

    public String getAfter() {
        return after;
    }

    public String getInside() {
        return inside;
    }

    public Integer getList() {
        return list;
    }

    public Integer getIndex() {
        return index;
    }
}
