package com.owlat.sdk.model.campaign;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

/** A sending campaign that paused itself and waits for a person to resume it in the app. */
public class CampaignPause {

    private final String reason;
    private final String pausedAt;
    private final int sent;
    private final int count;

    @JsonCreator
    public CampaignPause(
            @JsonProperty("reason") String reason,
            @JsonProperty("pausedAt") String pausedAt,
            @JsonProperty("sent") int sent,
            @JsonProperty("count") int count) {
        this.reason = reason;
        this.pausedAt = pausedAt;
        this.sent = sent;
        this.count = count;
    }

    /** {@code complaints} or {@code address_refusals}. */
    public String getReason() {
        return reason;
    }

    /** ISO 8601 timestamp. */
    public String getPausedAt() {
        return pausedAt;
    }

    /** Mail sent when it paused, since the start or since it was last resumed. */
    public int getSent() {
        return sent;
    }

    /** Complaints or refused addresses among it. */
    public int getCount() {
        return count;
    }
}
