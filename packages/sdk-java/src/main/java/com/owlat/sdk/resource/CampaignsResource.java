package com.owlat.sdk.resource;

import com.fasterxml.jackson.core.type.TypeReference;
import com.owlat.sdk.internal.HttpClient;
import com.owlat.sdk.model.ApiResponse;
import com.owlat.sdk.model.CursorPaginatedResponse;
import com.owlat.sdk.model.DeletedResource;
import com.owlat.sdk.model.PaginationParams;
import com.owlat.sdk.model.campaign.Campaign;
import com.owlat.sdk.model.campaign.CampaignInput;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/**
 * Prepare campaigns. Reads need the {@code campaigns:read} scope, writes
 * {@code campaigns:write}. Only drafts can be changed, and nothing here
 * schedules or sends one: a person does that in the app.
 */
public class CampaignsResource extends BaseResource {

    private static final String BASE_PATH = "/api/v1/campaigns";

    public CampaignsResource(HttpClient httpClient) {
        super(httpClient);
    }

    private static String campaignPath(String id) {
        return BASE_PATH + "/" + URLEncoder.encode(id, StandardCharsets.UTF_8);
    }

    /** {@link #list(PaginationParams)} from the start. */
    public CursorPaginatedResponse<Campaign> list() {
        return list(null);
    }

    /** List the campaigns, the most recently changed first, a page at a time. */
    public CursorPaginatedResponse<Campaign> list(PaginationParams params) {
        String path = BASE_PATH + (params == null ? "" : params.toQueryString());
        return httpClient.get(path, new TypeReference<CursorPaginatedResponse<Campaign>>() {});
    }

    /** @throws com.owlat.sdk.exception.NotFoundException if no campaign has the ID */
    public Campaign get(String id) {
        return httpClient.get(campaignPath(id),
                new TypeReference<ApiResponse<Campaign>>() {}).getData();
    }

    /**
     * Create a campaign as a draft.
     *
     * @throws com.owlat.sdk.exception.ForbiddenException if the workspace does not
     *         allow the from address as a sender (reason {@code sender_not_allowed})
     */
    public Campaign create(CampaignInput input) {
        return httpClient.post(BASE_PATH, input,
                new TypeReference<ApiResponse<Campaign>>() {}).getData();
    }

    /**
     * Change a draft: only the fields the input names.
     *
     * @throws com.owlat.sdk.exception.InvalidStateException if the campaign is not
     *         a draft (reason {@code campaign_not_draft})
     */
    public Campaign update(String id, CampaignInput input) {
        return httpClient.put(campaignPath(id), input,
                new TypeReference<ApiResponse<Campaign>>() {}).getData();
    }

    /** Move a draft to Recently deleted, where it can be restored in the app for 30 days. */
    public DeletedResource delete(String id) {
        return httpClient.delete(campaignPath(id),
                new TypeReference<ApiResponse<DeletedResource>>() {}).getData();
    }
}
