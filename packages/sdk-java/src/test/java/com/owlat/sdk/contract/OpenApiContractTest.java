package com.owlat.sdk.contract;

import com.fasterxml.jackson.annotation.JsonAutoDetect;
import com.fasterxml.jackson.annotation.PropertyAccessor;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JavaType;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.owlat.sdk.Owlat;
import com.owlat.sdk.OwlatConfig;
import com.owlat.sdk.RequestOptions;
import com.owlat.sdk.internal.JsonMapper;
import com.owlat.sdk.model.CursorPaginatedResponse;
import com.owlat.sdk.model.DeletedResource;
import com.owlat.sdk.model.PaginatedResponse;
import com.owlat.sdk.model.PaginationParams;
import com.owlat.sdk.model.brandkit.BrandKit;
import com.owlat.sdk.model.brandkit.BrandKitInput;
import com.owlat.sdk.model.brandkit.BrandKitSocialLink;
import com.owlat.sdk.model.campaign.Campaign;
import com.owlat.sdk.model.campaign.CampaignAudience;
import com.owlat.sdk.model.campaign.CampaignInput;
import com.owlat.sdk.model.contact.Contact;
import com.owlat.sdk.model.contact.CreateContactParams;
import com.owlat.sdk.model.contact.DeleteContactResponse;
import com.owlat.sdk.model.contact.UpdateContactParams;
import com.owlat.sdk.model.domain.DomainCheckRequest;
import com.owlat.sdk.model.domain.SendingDomainSetup;
import com.owlat.sdk.model.event.SendEventParams;
import com.owlat.sdk.model.event.SendEventResponse;
import com.owlat.sdk.model.limits.GetLimitsParams;
import com.owlat.sdk.model.limits.SendLimits;
import com.owlat.sdk.model.media.MediaAsset;
import com.owlat.sdk.model.media.UploadMediaParams;
import com.owlat.sdk.model.status.DeliveryStatus;
import com.owlat.sdk.model.template.BlockOperation;
import com.owlat.sdk.model.template.BlockPosition;
import com.owlat.sdk.model.template.EmailTranslation;
import com.owlat.sdk.model.template.PreviewLink;
import com.owlat.sdk.model.template.RenderParams;
import com.owlat.sdk.model.template.RenderResult;
import com.owlat.sdk.model.template.SavedBlock;
import com.owlat.sdk.model.template.SavedBlockInput;
import com.owlat.sdk.model.template.SavedBlockSummary;
import com.owlat.sdk.model.template.SavedBlockWriteResult;
import com.owlat.sdk.model.template.Template;
import com.owlat.sdk.model.template.TemplateBlocksResult;
import com.owlat.sdk.model.template.TemplateInput;
import com.owlat.sdk.model.template.TemplateSummary;
import com.owlat.sdk.model.template.TemplateTranslation;
import com.owlat.sdk.model.template.TemplateWriteOptions;
import com.owlat.sdk.model.template.TemplateWriteResult;
import com.owlat.sdk.model.template.TransactionalEmail;
import com.owlat.sdk.model.template.TransactionalEmailBlocksResult;
import com.owlat.sdk.model.template.TransactionalEmailInput;
import com.owlat.sdk.model.template.TransactionalEmailSummary;
import com.owlat.sdk.model.template.TransactionalEmailWriteOptions;
import com.owlat.sdk.model.template.TransactionalEmailWriteResult;
import com.owlat.sdk.model.template.TranslatedBlockText;
import com.owlat.sdk.model.topic.AddToTopicParams;
import com.owlat.sdk.model.topic.AddToTopicResponse;
import com.owlat.sdk.model.topic.RemoveFromTopicParams;
import com.owlat.sdk.model.topic.RemoveFromTopicResponse;
import com.owlat.sdk.model.topic.Topic;
import com.owlat.sdk.model.transactional.ListTransactionalSendsParams;
import com.owlat.sdk.model.transactional.SendTransactionalDryRun;
import com.owlat.sdk.model.transactional.SendTransactionalParams;
import com.owlat.sdk.model.transactional.SendTransactionalResponse;
import com.owlat.sdk.model.transactional.TransactionalAttachment;
import com.owlat.sdk.model.transactional.TransactionalSendStatus;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.function.Function;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The SDK against the public API contract: the OpenAPI document generated from
 * {@code packages/public-contract}, the same source the server validates with.
 *
 * <p>Each SDK call goes to an in-process server that answers with the
 * operation's documented example. The test then checks that the call used the
 * documented method and path, that the body the SDK put on the wire satisfies
 * the request schema (closed: no field the contract does not document), and
 * that the example reads into the SDK's model with unknown fields refused and
 * writes back to the same JSON, so a field that is missing, renamed or of a
 * different type in the model fails. The drift tests at the bottom prove each
 * of those checks fails when the contract and the SDK disagree.
 */
class OpenApiContractTest {

    /** One SDK call for an operation, and the model type its response body reads into. */
    private static final class Call {
        final Function<Owlat, Object> invoke;
        final Function<ObjectMapper, JavaType> responseType;
        final boolean wholeBody;

        Call(Function<Owlat, Object> invoke, Function<ObjectMapper, JavaType> responseType, boolean wholeBody) {
            this.invoke = invoke;
            this.responseType = responseType;
            this.wholeBody = wholeBody;
        }
    }

    private static final String CONTACT_ID = "k57c0ntact00000000000000000000";
    private static final String TOPIC_ID = "k57t0pic0000000000000000000000";
    private static final String BLOCK_ID = "k57bl0ck000000000000000000000";
    private static final String TEMPLATE_ID = "k57temp1ate000000000000000000";
    private static final String CAMPAIGN_ID = "k57campa1gn000000000000000000";
    private static final String MEDIA_ID = "k57med1a000000000000000000000";

    private static Function<ObjectMapper, JavaType> type(Class<?> model) {
        return mapper -> mapper.constructType(model);
    }

    /** Every keyed operation's SDK call, with every optional field the SDK can send filled in. */
    private static Map<String, Call> calls() {
        Map<String, Call> calls = new LinkedHashMap<>();
        calls.put("listContacts", new Call(
                owlat -> owlat.contacts().list(PaginationParams.builder().limit(25).cursor("c1").search("ada").build()),
                mapper -> mapper.getTypeFactory().constructParametricType(PaginatedResponse.class, Contact.class),
                true));
        calls.put("createContact", new Call(
                owlat -> owlat.contacts().create(
                        CreateContactParams.builder("ada@example.com").firstName("Ada").lastName("Lovelace").build()),
                type(Contact.class), false));
        calls.put("getContact", new Call(owlat -> owlat.contacts().get(CONTACT_ID), type(Contact.class), false));
        calls.put("updateContact", new Call(
                owlat -> owlat.contacts().update("ada@example.com", UpdateContactParams.builder()
                        .email("ada@example.com").firstName("Ada").lastName("Lovelace").build()),
                type(Contact.class), false));
        calls.put("deleteContact", new Call(
                owlat -> owlat.contacts().delete(CONTACT_ID), type(DeleteContactResponse.class), false));
        calls.put("sendEvent", new Call(
                owlat -> owlat.events().send(SendEventParams.builder("ada@example.com", "signup_completed")
                        .eventProperties(primitiveRecord())
                        .createContactIfNotExists(true)
                        .build(), RequestOptions.idempotencyKey("order-1001-signup")),
                type(SendEventResponse.class), false));
        calls.put("sendTransactional", new Call(
                owlat -> owlat.transactional().send(SendTransactionalParams.builder("ada@example.com")
                        .transactionalId("k57t3mpl4te0000000000000000000")
                        .slug("order-confirmation")
                        .dataVariables(primitiveRecord())
                        .language("en-US")
                        .attachment(TransactionalAttachment.builder("invoice.pdf")
                                .content("JVBERi0xLjQK").contentType("application/pdf").build())
                        .attachment(TransactionalAttachment.builder("terms.pdf")
                                .url("https://owlat.example/terms.pdf").build())
                        .build(), RequestOptions.idempotencyKey("order-1001-confirmation")),
                type(SendTransactionalResponse.class), false));
        calls.put("dryRunTransactional", new Call(
                owlat -> owlat.transactional().dryRun(SendTransactionalParams.builder("ada@example.com")
                        .transactionalId("k57t3mpl4te0000000000000000000")
                        .slug("order-confirmation")
                        .dataVariables(primitiveRecord())
                        .language("en-US")
                        .build()),
                type(SendTransactionalDryRun.class), false));
        calls.put("listTransactionalSends", new Call(
                owlat -> owlat.transactional().list(ListTransactionalSendsParams.builder()
                        .email("ada@example.com")
                        .since("2026-11-01T00:00:00.000Z")
                        .until("2026-11-02T00:00:00.000Z")
                        .limit(25)
                        .cursor("c1")
                        .build()),
                mapper -> mapper.getTypeFactory().constructParametricType(
                        CursorPaginatedResponse.class, TransactionalSendStatus.class),
                true));
        calls.put("getTransactionalSend", new Call(
                owlat -> owlat.transactional().get("k57s3nd00000000000000000000000"),
                type(TransactionalSendStatus.class), false));
        calls.put("listTopics", new Call(
                owlat -> owlat.topics().list(PaginationParams.builder().limit(25).cursor("c1").build()),
                mapper -> mapper.getTypeFactory().constructParametricType(PaginatedResponse.class, Topic.class),
                true));
        calls.put("addContactToTopic", new Call(
                owlat -> owlat.topics().addContact(
                        AddToTopicParams.builder(TOPIC_ID).email("ada@example.com").contactId(CONTACT_ID).build()),
                type(AddToTopicResponse.class), false));
        calls.put("removeContactFromTopic", new Call(
                owlat -> owlat.topics().removeContact(new RemoveFromTopicParams(TOPIC_ID, "ada@example.com")),
                type(RemoveFromTopicResponse.class), false));
        calls.put("listTransactionalEmails", new Call(
                owlat -> owlat.transactionalEmails().list(PaginationParams.builder().limit(25).cursor("c1").build()),
                mapper -> mapper.getTypeFactory().constructParametricType(
                        CursorPaginatedResponse.class, TransactionalEmailSummary.class),
                true));
        calls.put("createTransactionalEmail", new Call(
                owlat -> owlat.transactionalEmails().create(emailInput("order-confirmation")),
                type(TransactionalEmailWriteResult.class), false));
        calls.put("getTransactionalEmail", new Call(
                owlat -> owlat.transactionalEmails().get("order-confirmation"),
                type(TransactionalEmail.class), false));
        calls.put("putTransactionalEmail", new Call(
                owlat -> owlat.transactionalEmails().upsert("order-confirmation", emailInput(null),
                        TransactionalEmailWriteOptions.ifRevision(4).whilePublished()),
                type(TransactionalEmailWriteResult.class), false));
        calls.put("publishTransactionalEmail", new Call(
                owlat -> owlat.transactionalEmails().publish("order-confirmation",
                        TransactionalEmailWriteOptions.ifRevision(4)),
                type(TransactionalEmail.class), false));
        calls.put("unpublishTransactionalEmail", new Call(
                owlat -> owlat.transactionalEmails().unpublish("order-confirmation"),
                type(TransactionalEmail.class), false));
        calls.put("listSavedBlocks", new Call(
                owlat -> owlat.savedBlocks().list(PaginationParams.builder().limit(25).cursor("c1").build()),
                mapper -> mapper.getTypeFactory().constructParametricType(
                        CursorPaginatedResponse.class, SavedBlockSummary.class),
                true));
        calls.put("createSavedBlock", new Call(
                owlat -> owlat.savedBlocks().create(blockInput()),
                type(SavedBlockWriteResult.class), false));
        calls.put("getSavedBlock", new Call(
                owlat -> owlat.savedBlocks().get(BLOCK_ID), type(SavedBlock.class), false));
        calls.put("updateSavedBlock", new Call(
                owlat -> owlat.savedBlocks().update(BLOCK_ID, blockInput()),
                type(SavedBlockWriteResult.class), false));
        calls.put("editTransactionalEmailBlocks", new Call(
                owlat -> owlat.transactionalEmails().editBlocks("order-confirmation", blockOperations(),
                        TransactionalEmailWriteOptions.ifRevision(4).whilePublished()),
                type(TransactionalEmailBlocksResult.class), false));
        calls.put("createTransactionalEmailPreviewLink", new Call(
                owlat -> owlat.transactionalEmails().createPreviewLink("order-confirmation"),
                type(PreviewLink.class), false));
        calls.put("deleteTransactionalEmail", new Call(
                owlat -> owlat.transactionalEmails().delete("order-confirmation"),
                type(DeletedResource.class), false));
        calls.put("listTemplates", new Call(
                owlat -> owlat.templates().list(PaginationParams.builder().limit(25).cursor("c1").build()),
                mapper -> mapper.getTypeFactory().constructParametricType(
                        CursorPaginatedResponse.class, TemplateSummary.class), true));
        calls.put("createTemplate", new Call(
                owlat -> owlat.templates().create(templateInput()),
                type(TemplateWriteResult.class), false));
        calls.put("getTemplate", new Call(
                owlat -> owlat.templates().get(TEMPLATE_ID),
                type(Template.class), false));
        calls.put("updateTemplate", new Call(
                owlat -> owlat.templates().update(TEMPLATE_ID, templateInput(),
                        TemplateWriteOptions.ifRevision(4).whilePublished()),
                type(TemplateWriteResult.class), false));
        calls.put("editTemplateBlocks", new Call(
                owlat -> owlat.templates().editBlocks(TEMPLATE_ID, blockOperations(),
                        TemplateWriteOptions.ifRevision(4).whilePublished()),
                type(TemplateBlocksResult.class), false));
        calls.put("publishTemplate", new Call(
                owlat -> owlat.templates().publish(TEMPLATE_ID, TemplateWriteOptions.ifRevision(4)),
                type(Template.class), false));
        calls.put("unpublishTemplate", new Call(
                owlat -> owlat.templates().unpublish(TEMPLATE_ID),
                type(Template.class), false));
        calls.put("createTemplatePreviewLink", new Call(
                owlat -> owlat.templates().createPreviewLink(TEMPLATE_ID),
                type(PreviewLink.class), false));
        calls.put("deleteTemplate", new Call(
                owlat -> owlat.templates().delete(TEMPLATE_ID),
                type(DeletedResource.class), false));
        calls.put("deleteSavedBlock", new Call(
                owlat -> owlat.savedBlocks().delete(BLOCK_ID),
                type(DeletedResource.class), false));
        calls.put("listCampaigns", new Call(
                owlat -> owlat.campaigns().list(PaginationParams.builder().limit(25).cursor("c1").build()),
                mapper -> mapper.getTypeFactory().constructParametricType(
                        CursorPaginatedResponse.class, Campaign.class), true));
        calls.put("createCampaign", new Call(
                owlat -> owlat.campaigns().create(campaignInput(CampaignInput.builder("Spring launch"))),
                type(Campaign.class), false));
        calls.put("getCampaign", new Call(
                owlat -> owlat.campaigns().get(CAMPAIGN_ID),
                type(Campaign.class), false));
        calls.put("updateCampaign", new Call(
                owlat -> owlat.campaigns().update(CAMPAIGN_ID, campaignInput(CampaignInput.builder())),
                type(Campaign.class), false));
        calls.put("deleteCampaign", new Call(
                owlat -> owlat.campaigns().delete(CAMPAIGN_ID),
                type(DeletedResource.class), false));
        calls.put("listMedia", new Call(
                owlat -> owlat.media().list(PaginationParams.builder().limit(25).cursor("c1").build()),
                mapper -> mapper.getTypeFactory().constructParametricType(
                        CursorPaginatedResponse.class, MediaAsset.class), true));
        calls.put("uploadMedia", new Call(
                owlat -> owlat.media().upload(new UploadMediaParams(
                        "spring.png", "image/png", new byte[] {1, 2, 3}, "Tulips in a vase")),
                type(MediaAsset.class), false));
        calls.put("deleteMedia", new Call(
                owlat -> owlat.media().delete(MEDIA_ID),
                type(DeletedResource.class), false));
        calls.put("renderEmail", new Call(
                owlat -> owlat.render().email(RenderParams.builder(textBlocks("b-heading"))
                        .transactional()
                        .subject("Your order {{orderNumber}}")
                        .previewText("Arriving {{deliveryDay}}")
                        .translations(Map.of("de", new EmailTranslation("Deine Bestellung",
                                Map.of("b-heading", new TranslatedBlockText("<p>Danke</p>", "Los", "Bild")))))
                        .defaultLanguage("en")
                        .language("de")
                        .dataVariablesSchema(Map.of("orderNumber", "string"))
                        .dataVariables(primitiveRecord())
                        .darkMode(true)
                        .isLightOnly(false)
                        .build()),
                type(RenderResult.class), false));
        calls.put("getLimits", new Call(
                owlat -> owlat.limits().get(GetLimitsParams.bySlug("ada@example.com", "password-reset")),
                type(SendLimits.class), false));
        calls.put("getBrandKit", new Call(owlat -> owlat.brandKit().get(), type(BrandKit.class), false));
        calls.put("updateBrandKit", new Call(
                owlat -> owlat.brandKit().update(brandKitInput()), type(BrandKit.class), false));
        calls.put("getStatus", new Call(owlat -> owlat.status().get(), type(DeliveryStatus.class), false));
        calls.put("verifyDomain", new Call(
                owlat -> owlat.domains().verify("news.example.com"), type(DomainCheckRequest.class), false));
        calls.put("listDomains", new Call(
                owlat -> owlat.domains().list(),
                mapper -> mapper.getTypeFactory().constructCollectionType(List.class, SendingDomainSetup.class),
                false));
        return calls;
    }

    /** Every kind of block edit, with every position. */
    private static List<BlockOperation> blockOperations() {
        Map<String, Object> cleared = new LinkedHashMap<>();
        cleared.put("html", "<p>Hello</p>");
        cleared.put("fontSize", null);
        return List.of(
                BlockOperation.update("b-heading", cleared),
                BlockOperation.replace("b-heading", textBlocks("b-heading").get(0)),
                BlockOperation.insert(textBlocks("b-new"), BlockPosition.after("b-heading")),
                BlockOperation.insert(textBlocks("b-inner"), BlockPosition.inside("b-columns", 1)),
                BlockOperation.insertSavedBlock(BLOCK_ID, null),
                BlockOperation.insertSavedBlockCopy(BLOCK_ID, BlockPosition.inside("b-columns", 0, 2)),
                BlockOperation.move("b-new", BlockPosition.before("b-heading")),
                BlockOperation.move("b-new", BlockPosition.at(0)),
                BlockOperation.remove("b-new"),
                BlockOperation.detach("b-footer"));
    }

    /** A template input with every field the SDK can send. */
    private static TemplateInput templateInput() {
        return TemplateInput.builder("Spring newsletter")
                .subject("Spring is here")
                .previewText("New arrivals")
                .blocks(textBlocks("b-heading"))
                .translations(Map.of("de", new TemplateTranslation("Der Frühling ist da", "Neues",
                        Map.of("b-heading", new TranslatedBlockText("<p>Hallo</p>", "Los", "Bild")))))
                .defaultLanguage("en")
                .isLightOnly(true)
                .build();
    }

    /** Every field of a campaign, one of them cleared. */
    private static CampaignInput campaignInput(CampaignInput.Builder builder) {
        return builder.templateId(TEMPLATE_ID)
                .subject(null)
                .fromName("Example Shop")
                .fromEmail("news@example.com")
                .replyTo("hello@example.com")
                .audience(CampaignAudience.topic(TOPIC_ID))
                .build();
    }

    @Test
    void aFieldSetToNullIsSentAsNull() throws IOException {
        JsonNode update = JsonMapper.instance().valueToTree(blockOperations().get(0));
        assertTrue(update.get("content").get("fontSize").isNull());
        JsonNode campaign = JsonMapper.instance().readTree(JsonMapper.instance().writeValueAsString(
                CampaignInput.builder().subject(null).audience(null).build()));
        assertEquals(JsonMapper.instance().readTree("{\"subject\":null,\"audience\":null}"), campaign);
    }

    @Test
    void aLightOnlyChoiceOfNullIsSentAndOneNotMadeIsLeftOut() {
        JsonNode cleared = JsonMapper.instance().valueToTree(
                TemplateInput.builder("Spring newsletter").isLightOnly(null).build());
        assertTrue(cleared.get("isLightOnly").isNull());
        JsonNode leftOut = JsonMapper.instance().valueToTree(TemplateInput.builder("Spring newsletter").build());
        assertFalse(leftOut.has("isLightOnly"));
        JsonNode email = JsonMapper.instance().valueToTree(
                TransactionalEmailInput.builder("Welcome").isLightOnly(null).build());
        assertTrue(email.get("isLightOnly").isNull());
    }

    private static List<Map<String, Object>> textBlocks(String id) {
        Map<String, Object> content = new LinkedHashMap<>();
        content.put("html", "<p>Thanks for your order</p>");
        Map<String, Object> block = new LinkedHashMap<>();
        block.put("id", id);
        block.put("type", "text");
        block.put("content", content);
        return List.of(block);
    }

    /** An email input with every field the SDK can send. */
    private static TransactionalEmailInput emailInput(String slug) {
        return TransactionalEmailInput.builder("Order confirmation")
                .slug(slug)
                .subject("Your order {{orderNumber}}")
                .blocks(textBlocks("b-heading"))
                .translations(Map.of("de", new EmailTranslation("Deine Bestellung",
                        Map.of("b-heading", new TranslatedBlockText("<p>Danke</p>", "Los", "Bild")))))
                .dataVariablesSchema(Map.of("orderNumber", "string"))
                .dataVariableExamples(Map.of("orderNumber", "A-1001"))
                .defaultLanguage("en")
                .showUnsubscribe(false)
                .isLightOnly(true)
                .build();
    }

    /** A brand kit write with every field the SDK can send. */
    private static BrandKitInput brandKitInput() {
        return BrandKitInput.builder()
                .primaryColor("#0f766e")
                .secondaryColor("#282d3a")
                .textColor("#374151")
                .backgroundColor("#ffffff")
                .linkColor("#0f766e")
                .swatches(List.of("#f59e0b"))
                .headingFontFamily("'Montserrat', Arial, sans-serif")
                .bodyFontFamily("'Inter', Arial, sans-serif")
                .buttonRadius(6)
                .buttonPaddingX(24)
                .buttonPaddingY(12)
                .baseWidth(600)
                .isLightOnly(true)
                .footerCompanyName("Example Shop GmbH")
                .footerAddress("1 Example Street\n12345 Example City")
                .footerSocialLinks(List.of(new BrandKitSocialLink("github", "https://github.com/example")))
                .build();
    }

    private static SavedBlockInput blockInput() {
        return new SavedBlockInput("Footer", "Address and support link", textBlocks("b-footer"));
    }

    private static Map<String, Object> primitiveRecord() {
        Map<String, Object> values = new LinkedHashMap<>();
        values.put("plan", "pro");
        values.put("seats", 3);
        values.put("total", 42.5);
        values.put("trial", false);
        return values;
    }

    private OpenApiDocument document;
    private HttpServer server;
    private String baseUrl;

    // The recorded request and the canned answer.
    private volatile String method;
    private volatile String rawPath;
    private volatile String rawQuery;
    private volatile String body;
    private volatile Map<String, String> headers;
    private volatile int status = 200;
    private volatile String responseBody = "{}";

    @BeforeEach
    void start() throws IOException {
        document = OpenApiDocument.load();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", this::handle);
        server.start();
        baseUrl = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach
    void stop() {
        server.stop(0);
    }

    private void handle(HttpExchange exchange) throws IOException {
        method = exchange.getRequestMethod();
        rawPath = exchange.getRequestURI().getRawPath();
        rawQuery = exchange.getRequestURI().getRawQuery();
        body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
        Map<String, String> seen = new LinkedHashMap<>();
        exchange.getRequestHeaders().forEach((name, values) -> seen.put(name.toLowerCase(), values.get(0)));
        headers = seen;
        byte[] out = responseBody.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, out.length);
        exchange.getResponseBody().write(out);
        exchange.close();
    }

    private Owlat client() {
        return new Owlat(OwlatConfig.builder("lm_live_test").baseUrl(baseUrl).build());
    }

    // ── coverage ────────────────────────────────────────────────────────────

    /** Keyed operations the document lists that have no SDK call. */
    static Set<String> uncovered(OpenApiDocument document, Set<String> covered) {
        Set<String> missing = new TreeSet<>();
        for (OpenApiDocument.Operation operation : document.operations().values()) {
            boolean keyed = operation.node.path("security").size() > 0;
            if (keyed && !covered.contains(operation.id)) missing.add(operation.id);
        }
        return missing;
    }

    @Test
    void everyKeyedOperationHasAnSdkCall() {
        assertEquals(Set.of(), uncovered(document, calls().keySet()));
        for (String id : calls().keySet()) document.operation(id);
    }

    // ── each call against its operation ─────────────────────────────────────

    @TestFactory
    Stream<DynamicTest> everyCallMatchesItsOperation() {
        return calls().entrySet().stream().map(entry -> DynamicTest.dynamicTest(entry.getKey(), () -> {
            OpenApiDocument.Operation operation = document.operation(entry.getKey());
            List<String> problems = checkCall(document, operation, entry.getValue());
            assertEquals(List.of(), problems);
        }));
    }

    /** Every way one SDK call disagrees with its documented operation. */
    private List<String> checkCall(OpenApiDocument document, OpenApiDocument.Operation operation, Call call)
            throws IOException {
        List<String> problems = new ArrayList<>();
        JsonNode example = operation.successContent().get("example");
        status = operation.successStatus();
        responseBody = JsonMapper.instance().writeValueAsString(example);
        Object result = call.invoke.apply(client());

        if (!operation.method.equals(method)) problems.add("method " + method + ", documented " + operation.method);
        if (!operation.matchesPath(rawPath)) problems.add("path " + rawPath + ", documented " + operation.path);

        JsonNode requestSchema = operation.requestSchema();
        if (requestSchema != null) {
            JsonNode sent = JsonMapper.instance().readTree(body);
            problems.addAll(new SchemaValidator(document.root, true).validate(requestSchema, sent));
        } else if (!body.isEmpty()) {
            problems.add("sent a body the operation does not take: " + body);
        }
        problems.addAll(checkParameters(operation));

        JsonNode expected = call.wholeBody ? example : example.get("data");
        problems.addAll(readBack(call, expected, result));
        return problems;
    }

    /** Query parameters and headers the call sent that the operation does not document, or sent wrongly. */
    private List<String> checkParameters(OpenApiDocument.Operation operation) {
        List<String> problems = new ArrayList<>();
        Map<String, JsonNode> documented = new LinkedHashMap<>();
        for (JsonNode parameter : operation.node.path("parameters")) {
            documented.put(parameter.get("in").asText() + ":" + parameter.get("name").asText().toLowerCase(), parameter);
        }
        if (rawQuery != null) {
            for (String pair : rawQuery.split("&")) {
                String name = pair.split("=", 2)[0];
                if (!documented.containsKey("query:" + name.toLowerCase())) problems.add("undocumented query parameter " + name);
            }
        }
        for (Map.Entry<String, JsonNode> parameter : documented.entrySet()) {
            if (!parameter.getKey().startsWith("header:")) continue;
            String value = headers.get(parameter.getKey().substring("header:".length()));
            if (value == null) {
                problems.add("did not send the documented header " + parameter.getValue().get("name").asText());
                continue;
            }
            problems.addAll(new SchemaValidator(document.root, true)
                    .validate(parameter.getValue().get("schema"), JsonMapper.instance().getNodeFactory().textNode(value)));
        }
        return problems;
    }

    /**
     * Read the example into the model with unknown fields refused, then write the
     * model back and compare: a field the model lacks, renames or holds as a
     * different type shows up as a difference. The model writes no nulls, so the
     * example's null fields are left out of the comparison; the strict read has
     * already proved the model knows them. Numbers compare by value: JSON has one
     * number type, so a {@code double} field that read {@code 2} writes
     * {@code 2.0}, and the strict read already refuses a fraction in an integer.
     */
    static List<String> readBack(Call call, JsonNode expected, Object resultFromClient) {
        List<String> problems = new ArrayList<>();
        ObjectMapper strict = JsonMapper.instance().copy()
                .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, true)
                .configure(DeserializationFeature.ACCEPT_FLOAT_AS_INT, false);
        ObjectMapper fields = JsonMapper.instance().copy()
                .setVisibility(PropertyAccessor.ALL, JsonAutoDetect.Visibility.NONE)
                .setVisibility(PropertyAccessor.FIELD, JsonAutoDetect.Visibility.ANY);
        Object model;
        try {
            model = strict.readValue(strict.treeAsTokens(expected), call.responseType.apply(strict));
        } catch (IOException e) {
            problems.add("the model cannot read the documented response: " + e.getMessage());
            return problems;
        }
        JsonNode written = fields.valueToTree(model);
        JsonNode wanted = withoutNulls(expected);
        if (!wanted.equals(NUMBERS_BY_VALUE, written)) problems.add("model writes " + written + ", documented " + wanted);
        if (resultFromClient != null && !written.equals(NUMBERS_BY_VALUE, fields.valueToTree(resultFromClient))) {
            problems.add("the client returned something other than the documented response");
        }
        return problems;
    }

    private static final Comparator<JsonNode> NUMBERS_BY_VALUE = (a, b) -> {
        if (a.equals(b)) return 0;
        if (a.isNumber() && b.isNumber()) return a.decimalValue().compareTo(b.decimalValue());
        return 1;
    };

    private static JsonNode withoutNulls(JsonNode node) {
        if (node.isObject()) {
            ObjectNode out = JsonMapper.instance().createObjectNode();
            Iterator<Map.Entry<String, JsonNode>> fields = node.fields();
            while (fields.hasNext()) {
                Map.Entry<String, JsonNode> field = fields.next();
                if (!field.getValue().isNull()) out.set(field.getKey(), withoutNulls(field.getValue()));
            }
            return out;
        }
        if (node.isArray()) {
            ArrayNode out = JsonMapper.instance().createArrayNode();
            for (JsonNode item : node) out.add(withoutNulls(item));
            return out;
        }
        return node;
    }

    // ── the dry run of a send ───────────────────────────────────────────────

    @Test
    void aDryRunAgainstAServerWithoutTheRouteFailsWithTheNotFound() {
        // What a Convex router answers for a path it does not have.
        status = 404;
        responseBody = "No matching routes found";
        com.owlat.sdk.exception.NotFoundException thrown = assertThrows(
                com.owlat.sdk.exception.NotFoundException.class,
                () -> client().transactional().dryRun(SendTransactionalParams.builder("ada@example.com")
                        .slug("order-confirmation").build()));
        assertTrue(thrown.getMessage().contains("does not support dry runs"), thrown.getMessage());
        assertTrue(rawPath.endsWith("/dry-run"), rawPath);
    }

    @Test
    void everyDocumentedDoiStatusReadsIntoTheModel() throws IOException {
        JsonNode statuses = document.root.at("/components/schemas/AddToTopicResponse/properties/doiStatus/enum");
        assertTrue(statuses.size() > 0);
        for (JsonNode value : statuses) {
            ObjectNode response = (ObjectNode) document.operation("addContactToTopic").successContent().get("example").get("data").deepCopy();
            response.set("doiStatus", value);
            assertEquals(List.of(), readBack(calls().get("addContactToTopic"), response, null), value.asText());
        }
    }

    // ── the checks fail when the two sides disagree ─────────────────────────

    private OpenApiDocument mutated(String pointer, Function<ObjectNode, Object> change) {
        JsonNode copy = document.root.deepCopy();
        change.apply((ObjectNode) copy.at(pointer));
        return OpenApiDocument.of(copy);
    }

    @Test
    void aMissingOperationIsCaught() {
        OpenApiDocument extended = mutated("/paths", paths -> paths.set("/api/v1/segments",
                JsonMapper.instance().createObjectNode().set("get", JsonMapper.instance().createObjectNode()
                        .put("operationId", "listSegments")
                        .set("security", JsonMapper.instance().createArrayNode().add(JsonMapper.instance().createObjectNode())))));
        assertEquals(Set.of("listSegments"), uncovered(extended, calls().keySet()));
    }

    @Test
    void aNewRequiredRequestFieldIsCaught() throws IOException {
        OpenApiDocument stricter = mutated("/components/schemas/CreateContactRequest",
                schema -> ((ArrayNode) schema.get("required")).add("phone"));
        List<String> problems = checkCall(stricter, stricter.operation("createContact"), calls().get("createContact"));
        assertTrue(problems.stream().anyMatch(p -> p.contains("missing required field 'phone'")), problems.toString());
    }

    @Test
    void aFieldTheContractDoesNotDocumentIsCaught() throws IOException {
        OpenApiDocument narrower = mutated("/components/schemas/CreateContactRequest/properties",
                properties -> properties.remove("lastName"));
        List<String> problems = checkCall(narrower, narrower.operation("createContact"), calls().get("createContact"));
        assertTrue(problems.stream().anyMatch(p -> p.contains("lastName: not a documented field")), problems.toString());
    }

    @Test
    void aChangedResponseFieldTypeIsCaught() throws IOException {
        ObjectNode response = (ObjectNode) document.operation("sendEvent").successContent().get("example").get("data").deepCopy();
        response.put("triggeredAutomations", "2");
        assertFalse(readBack(calls().get("sendEvent"), response, null).isEmpty());
    }

    @Test
    void aResponseFieldTheModelLacksIsCaught() throws IOException {
        ObjectNode response = (ObjectNode) document.operation("getContact").successContent().get("example").get("data").deepCopy();
        response.put("phone", "+15550100");
        assertFalse(readBack(calls().get("getContact"), response, null).isEmpty());
    }

    @Test
    void aNestedVariableValueIsOutsideTheContract() throws IOException {
        JsonNode schema = document.root.at("/components/schemas/SendTransactionalRequest");
        ObjectNode request = JsonMapper.instance().createObjectNode().put("email", "ada@example.com").put("slug", "welcome");
        request.set("dataVariables", JsonMapper.instance().createObjectNode()
                .set("order", JsonMapper.instance().createObjectNode().put("id", 1)));
        assertFalse(new SchemaValidator(document.root, true).validate(schema, request).isEmpty());
    }

    /** Whether a request body conforms to a request schema of the document. */
    private boolean conforms(OpenApiDocument document, String schemaName, String json) throws IOException {
        JsonNode schema = document.root.at("/components/schemas/" + schemaName);
        return new SchemaValidator(document.root, true).validate(schema, JsonMapper.instance().readTree(json)).isEmpty();
    }

    @Test
    void aReferenceMustBeANonemptyString() throws IOException {
        for (String json : List.of(
                "{\"email\":\"ada@example.com\",\"slug\":\"\"}",
                "{\"email\":\"ada@example.com\",\"transactionalId\":null}",
                "{\"email\":\"ada@example.com\",\"transactionalId\":\"\",\"slug\":null}")) {
            assertFalse(conforms(document, "SendTransactionalRequest", json), json);
        }
        for (String json : List.of("{\"email\":\"\"}", "{\"contactId\":null}", "{\"email\":null,\"contactId\":\"\"}")) {
            assertFalse(conforms(document, "AddContactToTopicRequest", json), json);
        }
    }

    @Test
    void anEmptyOrNullReferenceBesideAUsableOneIsInsideTheContract() throws IOException {
        for (String json : List.of(
                "{\"email\":\"ada@example.com\",\"slug\":\"welcome\",\"transactionalId\":null}",
                "{\"email\":\"ada@example.com\",\"slug\":\"\",\"transactionalId\":\"k57t3mpl4te0000000000000000000\"}")) {
            assertTrue(conforms(document, "SendTransactionalRequest", json), json);
        }
        for (String json : List.of("{\"email\":\"\",\"contactId\":\"" + CONTACT_ID + "\"}", "{\"email\":\"ada@example.com\",\"contactId\":null}")) {
            assertTrue(conforms(document, "AddContactToTopicRequest", json), json);
        }
    }

    @Test
    void aPropertyNameRuleIsEnforced() throws IOException {
        OpenApiDocument keyed = mutated("/components/schemas/SendTransactionalRequest/properties/dataVariables/propertyNames",
                names -> names.put("pattern", "^[a-z]+$"));
        assertTrue(conforms(keyed, "SendTransactionalRequest",
                "{\"email\":\"ada@example.com\",\"slug\":\"welcome\",\"dataVariables\":{\"plan\":\"pro\"}}"));
        assertFalse(conforms(keyed, "SendTransactionalRequest",
                "{\"email\":\"ada@example.com\",\"slug\":\"welcome\",\"dataVariables\":{\"Plan\":\"pro\"}}"));
    }

    @Test
    void anUnsupportedKeywordAnywhereInTheSchemaFails() {
        OpenApiDocument underNames = mutated("/components/schemas/SendTransactionalRequest/properties/dataVariables/propertyNames",
                names -> names.put("format", "email"));
        // The body sends no dataVariables: the keyword fails the check although no value reaches it.
        assertThrows(IllegalArgumentException.class,
                () -> conforms(underNames, "SendTransactionalRequest", "{\"email\":\"ada@example.com\",\"slug\":\"welcome\"}"));
        OpenApiDocument underBranch = mutated("/components/schemas/SendTransactionalRequest/anyOf/0/properties/transactionalId",
                id -> id.put("format", "uuid"));
        assertThrows(IllegalArgumentException.class,
                () -> conforms(underBranch, "SendTransactionalRequest", "{\"email\":\"ada@example.com\",\"slug\":\"welcome\"}"));
    }
}
