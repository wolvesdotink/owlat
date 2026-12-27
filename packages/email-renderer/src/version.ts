/**
 * Version of the HTML this renderer produces. Bump it when rendering the same
 * blocks produces materially different HTML (apps/api/convex/CONVENTIONS.md,
 * "Versioning rules"). Whoever stores rendered HTML records the version that
 * rendered it in `rendererVersion` (emailTemplates, transactionalEmails,
 * shareLinks): the browser editor sends it with every save, and the API's
 * saved-block rerender stamps it after rendering in Node.
 *
 * A leaf module, reachable through the `@owlat/email-renderer/version`
 * subpath, so the Convex runtime can read it without bundling the renderer.
 *
 * History:
 *   1  Output before versions were bumped.
 *   2  A single-open accordion's radio inputs are named after its own Block
 *      (`owlat-accordion-<blockId>`) instead of sharing `owlat-accordion`, so
 *      two accordions in one email no longer close each other's sections.
 *   3  Non-stacking columns sit in a full-width table row, a full-width
 *      button's anchor is `box-sizing:border-box`, a button keeps an explicit
 *      padding of 0, and a table with a border radius keeps separate borders.
 *   4  A root block's margin is a cell outside the table that carries its
 *      background and border. A nested text, image, button or divider item
 *      draws its own padding (unless it is an editor default), margin,
 *      background, border and corner radius. `mobileFontSize` reaches root
 *      headings and nested text.
 *   5  A transactional email's conditional and repeated root Blocks stay in
 *      its HTML and text once each, between region markers the send resolves
 *      against the request's data (`sendTimeBlockLogic`), instead of being
 *      decided without data.
 *   6  Dark mode leaves the text colours of a surface with its own background
 *      (a block without dark colours, a nested container, column or item, or
 *      an inline highlight) as they are, gives `darkTextColor` to the
 *      elements inside its block, and keeps button labels out of the dark
 *      link colour. A full-width block carries its dark colour variables.
 *   7  A button has a real size and alignment in Outlook on Windows, as a
 *      padded cell or a VML shape around the one link every client uses.
 *      Its font size and line height are explicit, so a button in a column
 *      is as tall as one outside.
 *   8  The head holds up to three style elements: base and responsive rules
 *      in syntax Gmail parses, then dark mode and animations, then the
 *      author's customCss, so CSS Gmail rejects no longer takes the mobile
 *      layout with it. The dark rules are shorter. The outermost table
 *      follows the dark background.
 *   9  Columns restore the root font size and line height. The gap lies
 *      only between columns, as cells of its own in Outlook on Windows,
 *      together with the column's padding, background and border. An rtl or
 *      reversed row sets the row direction once, so any number of columns
 *      keeps its order. Outlook reads no div between a table row and its
 *      cell.
 *   10  Accordion, menu and carousel are complete static blocks, and head
 *      CSS adds their toggles only in clients that support them. The body
 *      holds no style element. A video is its thumbnail as a 16:9
 *      background with a play button of plain boxes, and a VML group in
 *      Outlook on Windows. Carousel ids come from the Block's id instead of
 *      a random number.
 *   11  Every block gets the width left inside its section or parent, so no
 *      Outlook table, image or VML shape is wider than its container. An
 *      image at 100% fills a stacked column, and a fixed image height is
 *      dropped on a phone. A hero without an image has a plain cell in
 *      Outlook.
 *   12  A data table has no presentation role, so screen readers announce
 *      its headers. Stacked tables share class-scoped rules and carry their
 *      column names as text. A hidden column takes its width with it. The
 *      header, footer, striped rows and coloured cells keep their text
 *      colour in dark mode.
 *   13  Text and raw HTML blocks keep strikethrough, center, font, common
 *      presentational attributes, background images over http(s) and more
 *      inline styles. Negative margins and functions such as expression()
 *      inside a colour or border are dropped.
 *   14  A text block's mobile font size is a class named after the size,
 *      with one shared rule per size, instead of an attribute selector
 *      Gmail removes.
 *   15  A spacer is exactly as tall as its height plus the padding its
 *      author set; the shared default padding no longer applies. Social
 *      icons can show the network name next to them, their alt text is
 *      readable when images are blocked, and a stored outline style uses
 *      the filled icons.
 *   16  A container at the root honours its background image and maximum
 *      width, in Outlook on Windows too. A fluid hero aligns its content to
 *      the top, middle or bottom. A full-width block shrinks with the
 *      window in clients that drop the head CSS.
 *   17  Theme defaults and the hide settings apply to blocks at every level,
 *      not only at the root. A nested heading without a weight is bold. A
 *      block hidden on desktop is left out of Outlook on Windows.
 *   18  A right-to-left document also sets its direction on the content
 *      wrapper, mirrors the accordion arrow, the list bullets and the
 *      progress bar, and keeps a left alignment the author chose. Left-to-
 *      right emails are unchanged.
 *   19  The hosted social icons load from `social-icons/badge`, where the
 *      badge fills the whole image. A block without an icon size draws
 *      them at 32px.
 *   20  No element needs `box-sizing`, which Yahoo, AOL, Orange and Gmail's
 *      mobile webmail ignore. A column's width, its share of the gap and its
 *      padding and border sit on separate divs, so the row no longer wraps
 *      there. A stacked column and a button of full or percentage width are
 *      blocks that fill their parent. A row that does not stack keeps
 *      separate borders and stays inside its container.
 *   21  The resets stay in the head instead of being copied onto every table
 *      and cell, so an email is up to half as large. A table keeps an inline
 *      `border-collapse` where it changes the look: with borders, spacing or
 *      padding of its own.
 *   22  A gradient of opaque colours without a background colour has one of
 *      its stops as a solid colour under it, for clients that drop CSS
 *      gradients: the stop that contrasts most with the text on it.
 *   23  Every colour is six-digit hex where it is solid. A see-through one is
 *      preceded by its blend with what it sits on, for clients that drop
 *      `rgba()`. Gradients in any colour notation have a solid colour under
 *      them.
 *   24  The dark-mode picture of an image has no `srcset` or `sizes`, which
 *      list the light picture's files, and is left out of Outlook on Windows,
 *      which draws hidden images. One without a usable address is left out
 *      everywhere.
 *   25  A block hidden on desktop is hidden inline and shown by a phone media
 *      query, so a client without media queries shows the desktop version
 *      alone. The text part leaves such a block out.
 *   26  Columns that stack do so when their row is too narrow, also in clients
 *      without media queries. Without `calc()` too, they wrap at the width
 *      they have in the full email. The gap between them is a margin in
 *      percent of the row.
 *   27  Outlook on Windows gets a substitute for every web font, the first
 *      system font after it in its stack, and no longer sees the links and
 *      `@font-face` rules that load web fonts. An email in system fonts is
 *      unchanged.
 *   28  Headings are in the theme's heading font, also without heading
 *      defaults, and so are heading tags inside a text block. An email whose
 *      theme names none, or the body font, is unchanged. A quoted value in
 *      custom CSS no longer ends the style attribute it is inlined into.
 *   29  A block's own dark background and text colour also reach clients that
 *      follow dark styles but drop CSS variables, such as Outlook.com. An
 *      email whose blocks set neither is unchanged.
 *   30  A heading in a column, container, hero or accordion section keeps its
 *      heading tag. The content wrapper names the language. Paragraphs and
 *      lists in a text block carry the margins browsers give them, unless the
 *      author or the custom CSS sets margins. Headings take the dark text
 *      colour in Outlook.com, as the text around them does.
 *   31  In dark mode an accordion, the label inside a progress bar and coloured
 *      elements inside text and raw HTML keep the text colours of their own
 *      background, and an accordion takes its block's dark background. The
 *      table caption, the menu icon and the alt text of social icons follow
 *      the dark colours. Links do too in Outlook.com, which needs a class on
 *      each of them.
 *   32  A full-width block paints its gradient, over the solid colour other
 *      blocks have under theirs. In dark mode it gives way to a dark background
 *      of the block. A long address or word in a text, list or button breaks
 *      where it does not fit.
 *   33  A button with a border and a corner radius has a round border in the
 *      clients that follow `border-radius`. Other emails are unchanged.
 *   34  In dark mode a nested container and a column take their own dark
 *      background and text colour, and a highlight keeps the text colour of
 *      its block instead of the email's. A social icon can have a dark mode
 *      picture. An email that uses none of these is unchanged.
 *   35  An inline style with `!important` comes after a copy without it, so it
 *      also works in GMX, WEB.DE, Orange and Outlook on Windows. That is the
 *      reset of tables with borders, the separate borders of rounded tables,
 *      and custom CSS that uses `!important`.
 *   36  A long address or word in a table, menu label or accordion title breaks
 *      where it does not fit. In dark mode the gradient of a block of any width
 *      gives way to the block's dark background. Other emails are unchanged.
 *   37  The text part of a template follows the conditions and repeats of its
 *      Blocks, as the HTML does. The HTML is unchanged.
 *   38  A numbered list in a text or raw HTML block has its numbers in the text
 *      part. The HTML is unchanged.
 *   39  A table set to scroll does so in the engine of iPhones, instead of
 *      widening the email. Other phones that follow media queries break its
 *      words where they do not fit. Other emails are unchanged.
 *   40  A paragraph or heading tag around the text of a heading block becomes
 *      the heading itself, and other blocks in one stand in a `div` with a
 *      heading role. The block's styles therefore reach a heading tag inside
 *      it. Table rows and cells outside a table are dropped, their text stays.
 *      Other emails are unchanged.
 *   41  A social block in a container draws its own background, border, padding
 *      and margin. An author's inline style with `!important` comes after a
 *      copy without it, as custom CSS has since version 35, and after the
 *      styles it outranks. Other emails are unchanged.
 *   42  A quote and a nested list start and end on lines of their own in the
 *      text part. In the HTML, the words on both sides of such an edge no
 *      longer count as one long word. Other emails are unchanged.
 *   43  Dark mode takes over the text colour of any element that sets one, such
 *      as a list item, a bold word, a quote or a `<font>`, unless it paints a
 *      background. Such parts of a link take the link colour, and the words in a
 *      `<mark>` keep theirs. In light mode every email is unchanged.
 *   44  The text part names the address of a link once when the link's text is
 *      that address and holds an `&`. The HTML is unchanged.
 *   45  The label inside a progress bar is black where white is hard to read on
 *      the bar. A columns block in a container draws its own background,
 *      border, padding and margin. The text part keeps a tag such as `<b>`
 *      that a link's text spells out. Other emails are unchanged.
 *   46  The body cells of a table are in the theme's text colour. An email whose
 *      theme names none is unchanged.
 */
export const EMAIL_RENDERER_VERSION = 46;
