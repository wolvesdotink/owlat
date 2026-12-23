package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonValue;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.util.List;
import java.util.Map;

/** One edit of an email's blocks. A request applies its operations in order, all of them or none. */
public class BlockOperation {

    /** Keeps {@code null} values, which remove a field; the SDK's own mapper leaves them out. */
    private static final ObjectMapper CONTENT = new ObjectMapper();
    private static final ObjectMapper POSITIONS =
            new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);

    private final ObjectNode json;

    private BlockOperation(ObjectNode json) {
        this.json = json;
    }

    @JsonValue
    private JsonNode toJson() {
        return json;
    }

    private static ObjectNode operation(String op) {
        return CONTENT.createObjectNode().put("op", op);
    }

    private static BlockOperation placed(ObjectNode json, BlockPosition position) {
        if (position != null) json.set("position", POSITIONS.valueToTree(position));
        return new BlockOperation(json);
    }

    /** Change some fields of a block's content. A field set to {@code null} is removed. */
    public static BlockOperation update(String blockId, Map<String, Object> content) {
        ObjectNode json = operation("update").put("blockId", blockId);
        json.set("content", CONTENT.valueToTree(content));
        return new BlockOperation(json);
    }

    /** Put another block in a block's place. It keeps the id, and with it the translations. */
    public static BlockOperation replace(String blockId, Map<String, Object> block) {
        ObjectNode json = operation("replace").put("blockId", blockId);
        json.set("block", CONTENT.valueToTree(block));
        return new BlockOperation(json);
    }

    /** Add blocks; a {@code null} position is the end of the email. A block without an id gets one. */
    public static BlockOperation insert(List<Map<String, Object>> blocks, BlockPosition position) {
        ObjectNode json = operation("insert");
        json.set("blocks", CONTENT.valueToTree(blocks));
        return placed(json, position);
    }

    /**
     * Add the blocks of a saved block, linked: the copy follows every later
     * change of the saved block and sits at the top level.
     */
    public static BlockOperation insertSavedBlock(String savedBlockId, BlockPosition position) {
        return placed(operation("insert_saved_block").put("savedBlockId", savedBlockId).put("linked", true), position);
    }

    /** Add a copy of a saved block's blocks that can be edited on its own. */
    public static BlockOperation insertSavedBlockCopy(String savedBlockId, BlockPosition position) {
        return placed(operation("insert_saved_block").put("savedBlockId", savedBlockId).put("linked", false), position);
    }

    /** Move a block. A linked saved block moves as a whole. */
    public static BlockOperation move(String blockId, BlockPosition position) {
        return placed(operation("move").put("blockId", blockId), position);
    }

    /** Remove a block with everything in it. A linked saved block is removed as a whole. */
    public static BlockOperation remove(String blockId) {
        return new BlockOperation(operation("remove").put("blockId", blockId));
    }

    /** Turn a linked saved block into blocks of this email that can be edited on their own. */
    public static BlockOperation detach(String blockId) {
        return new BlockOperation(operation("detach").put("blockId", blockId));
    }
}
