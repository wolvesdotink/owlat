package com.owlat.sdk.model.campaign;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

/** A campaign: which template goes to whom, from which sender. */
public class Campaign {

    private final String id;
    private final String name;
    private final String status;
    private final CampaignPause pause;
    private final CampaignRestCancelled restCancelled;
    private final String templateId;
    private final String subject;
    private final String fromName;
    private final String fromEmail;
    private final String replyTo;
    private final CampaignAudience audience;
    private final String scheduledAt;
    private final String sentAt;
    private final String createdAt;
    private final String updatedAt;

    @JsonCreator
    public Campaign(
            @JsonProperty("id") String id,
            @JsonProperty("name") String name,
            @JsonProperty("status") String status,
            @JsonProperty("pause") CampaignPause pause,
            @JsonProperty("restCancelled") CampaignRestCancelled restCancelled,
            @JsonProperty("templateId") String templateId,
            @JsonProperty("subject") String subject,
            @JsonProperty("fromName") String fromName,
            @JsonProperty("fromEmail") String fromEmail,
            @JsonProperty("replyTo") String replyTo,
            @JsonProperty("audience") CampaignAudience audience,
            @JsonProperty("scheduledAt") String scheduledAt,
            @JsonProperty("sentAt") String sentAt,
            @JsonProperty("createdAt") String createdAt,
            @JsonProperty("updatedAt") String updatedAt) {
        this.id = id;
        this.name = name;
        this.status = status;
        this.pause = pause;
        this.restCancelled = restCancelled;
        this.templateId = templateId;
        this.subject = subject;
        this.fromName = fromName;
        this.fromEmail = fromEmail;
        this.replyTo = replyTo;
        this.audience = audience;
        this.scheduledAt = scheduledAt;
        this.sentAt = sentAt;
        this.createdAt = createdAt;
        this.updatedAt = updatedAt;
    }

    public String getId() {
        return id;
    }

    public String getName() {
        return name;
    }

    /** {@code draft}, {@code pending_review}, {@code scheduled}, {@code sending}, {@code sent} or {@code cancelled}. */
    public String getStatus() {
        return status;
    }

    /** Set while a {@code sending} campaign is paused, else {@code null}. */
    public CampaignPause getPause() {
        return pause;
    }

    /** Set when a person cancelled the rest of the campaign while it was being sent, else {@code null}. */
    public CampaignRestCancelled getRestCancelled() {
        return restCancelled;
    }

    /** The template it sends, or {@code null} while none is chosen. */
    public String getTemplateId() {
        return templateId;
    }

    /** Replaces the template's subject, or {@code null} to use that one. */
    public String getSubject() {
        return subject;
    }

    public String getFromName() {
        return fromName;
    }

    public String getFromEmail() {
        return fromEmail;
    }

    public String getReplyTo() {
        return replyTo;
    }

    public CampaignAudience getAudience() {
        return audience;
    }

    /** ISO 8601 timestamp of the scheduled start, or {@code null}. */
    public String getScheduledAt() {
        return scheduledAt;
    }

    /** ISO 8601 timestamp of when it was sent, or {@code null}. */
    public String getSentAt() {
        return sentAt;
    }

    public String getCreatedAt() {
        return createdAt;
    }

    public String getUpdatedAt() {
        return updatedAt;
    }
}
