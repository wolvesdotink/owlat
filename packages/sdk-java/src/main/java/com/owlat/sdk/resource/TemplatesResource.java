package com.owlat.sdk.resource;

import com.fasterxml.jackson.core.type.TypeReference;
import com.owlat.sdk.internal.HttpClient;
import com.owlat.sdk.internal.HttpMethod;
import com.owlat.sdk.model.ApiResponse;
import com.owlat.sdk.model.CursorPaginatedResponse;
import com.owlat.sdk.model.DeletedResource;
import com.owlat.sdk.model.PaginationParams;
import com.owlat.sdk.model.template.BlockOperation;
import com.owlat.sdk.model.template.PreviewLink;
import com.owlat.sdk.model.template.Template;
import com.owlat.sdk.model.template.TemplateBlocksResult;
import com.owlat.sdk.model.template.TemplateInput;
import com.owlat.sdk.model.template.TemplateSummary;
import com.owlat.sdk.model.template.TemplateWriteOptions;
import com.owlat.sdk.model.template.TemplateWriteResult;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * Read and write the marketing templates campaigns and automations send. Reads
 * need the {@code templates:read} scope, writes {@code templates:write}, and
 * publishing or changing a template that is being sent
 * {@code templates:publish}: a key without that one can only draft.
 */
public class TemplatesResource extends BaseResource {

    private static final String BASE_PATH = "/api/v1/templates";

    public TemplatesResource(HttpClient httpClient) {
        super(httpClient);
    }

    private static String templatePath(String id) {
        return BASE_PATH + "/" + URLEncoder.encode(id, StandardCharsets.UTF_8);
    }

    private static String revisionHeader(TemplateWriteOptions options) {
        return options == null || options.getIfRevision() == null
                ? null
                : "\"" + options.getIfRevision() + "\"";
    }

    /** {@link #list(PaginationParams)} from the start. */
    public CursorPaginatedResponse<TemplateSummary> list() {
        return list(null);
    }

    /** List the templates, oldest first, a page at a time, without their content. */
    public CursorPaginatedResponse<TemplateSummary> list(PaginationParams params) {
        String path = BASE_PATH + (params == null ? "" : params.toQueryString());
        return httpClient.get(path, new TypeReference<CursorPaginatedResponse<TemplateSummary>>() {});
    }

    /**
     * Get a template with its content. Its {@link Template#toInput()} is what
     * {@link #update} accepts.
     *
     * @throws com.owlat.sdk.exception.NotFoundException if no template has the ID
     */
    public Template get(String id) {
        return httpClient.get(templatePath(id),
                new TypeReference<ApiResponse<Template>>() {}).getData();
    }

    /** Create a marketing template as a draft. */
    public TemplateWriteResult create(TemplateInput input) {
        return httpClient.post(BASE_PATH, input,
                new TypeReference<ApiResponse<TemplateWriteResult>>() {}).getData();
    }

    /** {@link #update(String, TemplateInput, TemplateWriteOptions)} without options. */
    public TemplateWriteResult update(String id, TemplateInput input) {
        return update(id, input, null);
    }

    /**
     * Replace a template's editable fields. A field left out takes its default.
     * To change one block, use {@link #editBlocks(String, List)}.
     *
     * @throws com.owlat.sdk.exception.ConflictException if the revision in the
     *         options is no longer current
     * @throws com.owlat.sdk.exception.InvalidStateException if the template is
     *         published and the options do not say {@code whilePublished}
     */
    public TemplateWriteResult update(String id, TemplateInput input, TemplateWriteOptions options) {
        String path = templatePath(id)
                + (options != null && options.isWhilePublished() ? "?whilePublished=true" : "");
        return httpClient.conditional(HttpMethod.PUT, path, input,
                new TypeReference<ApiResponse<TemplateWriteResult>>() {},
                revisionHeader(options)).getData();
    }

    /** {@link #editBlocks(String, List, TemplateWriteOptions)} without options. */
    public TemplateBlocksResult editBlocks(String id, List<BlockOperation> operations) {
        return editBlocks(id, operations, null);
    }

    /**
     * Change single blocks without sending the rest. The operations are applied
     * in order, all of them or none.
     *
     * @throws com.owlat.sdk.exception.ValidationException if an operation names a
     *         block or saved block that does not exist; its data names the operation
     * @throws com.owlat.sdk.exception.ConflictException if the revision in the
     *         options is no longer current
     */
    public TemplateBlocksResult editBlocks(String id, List<BlockOperation> operations,
                                           TemplateWriteOptions options) {
        String path = templatePath(id) + "/blocks"
                + (options != null && options.isWhilePublished() ? "?whilePublished=true" : "");
        return httpClient.conditional(HttpMethod.POST, path, Map.of("operations", operations),
                new TypeReference<ApiResponse<TemplateBlocksResult>>() {},
                revisionHeader(options)).getData();
    }

    /** {@link #publish(String, TemplateWriteOptions)} without a revision check. */
    public Template publish(String id) {
        return publish(id, null);
    }

    /** Publish a template. Publishing a published template changes nothing. */
    public Template publish(String id, TemplateWriteOptions options) {
        return httpClient.conditional(HttpMethod.POST, templatePath(id) + "/publish", null,
                new TypeReference<ApiResponse<Template>>() {},
                revisionHeader(options)).getData();
    }

    /** Return a template to draft. */
    public Template unpublish(String id) {
        return httpClient.post(templatePath(id) + "/unpublish", null,
                new TypeReference<ApiResponse<Template>>() {}).getData();
    }

    /** Make a public link that shows the template as it is now, for someone without an account. */
    public PreviewLink createPreviewLink(String id) {
        return httpClient.post(templatePath(id) + "/preview-link", null,
                new TypeReference<ApiResponse<PreviewLink>>() {}).getData();
    }

    /**
     * Move a template to Recently deleted, where it can be restored in the app for 30 days.
     *
     * @throws com.owlat.sdk.exception.InvalidStateException if a scheduled or sending
     *         campaign uses it (reason {@code template_in_use})
     */
    public DeletedResource delete(String id) {
        return httpClient.delete(templatePath(id),
                new TypeReference<ApiResponse<DeletedResource>>() {}).getData();
    }
}
