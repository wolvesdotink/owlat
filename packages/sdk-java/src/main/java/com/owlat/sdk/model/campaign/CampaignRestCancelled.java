package com.owlat.sdk.model.campaign;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

/**
 * A person cancelled the rest of a campaign while it was being sent. Its status is {@code sending}
 * until the last mail is settled, then {@code sent}.
 */
public class CampaignRestCancelled {

    private final String cancelledAt;
    private final Integer notSent;

    @JsonCreator
    public CampaignRestCancelled(
            @JsonProperty("cancelledAt") String cancelledAt, @JsonProperty("notSent") Integer notSent) {
        this.cancelledAt = cancelledAt;
        this.notSent = notSent;
    }

    /** ISO 8601 timestamp. */
    public String getCancelledAt() {
        return cancelledAt;
    }

    /** How many recipients did not get the mail, or {@code null} while they are counted. */
    public Integer getNotSent() {
        return notSent;
    }
}
