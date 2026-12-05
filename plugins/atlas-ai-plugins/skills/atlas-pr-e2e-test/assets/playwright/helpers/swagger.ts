// Drives an API's Swagger UI page the way a person would: open the operation, "Try it out", fill
// parameters and body, "Execute", read the live response. The video then shows the request and
// the answer. Returned locators are meant for evidence marks ({ mark }).
//
// Secrets never go on screen: pass an API key with `useApiKeyHeader()`, which adds it to every
// request to the API instead of typing it into the "Authorize" dialog.
import { expect, type Locator, type Page } from '@playwright/test';

export interface SwaggerCall {
  /** Path and query parameters, and header parameters Swagger shows as inputs, by name. */
  params?: Record<string, string>;
  /** JSON request body. */
  body?: unknown;
}

export interface SwaggerResult {
  status: number;
  /** Response body as Swagger shows it (pretty-printed JSON or text); '' when empty. */
  body: string;
  /** Parsed JSON body, or undefined when it is not JSON. */
  json: any;
  /** The operation block, its Execute button, the status cell and the body cell, for marks. */
  operation: Locator;
  executeButton: Locator;
  statusCell: Locator;
  bodyCell: Locator;
}

/** Thrown when a case sends a value Swagger UI does not offer (an enum value outside the list). */
export class SwaggerValueNotOffered extends Error {
  constructor(readonly parameter: string, readonly value: string, readonly offered: string[]) {
    super(`Swagger UI offers no "${value}" for ${parameter} (offers: ${offered.join(', ')})`);
  }
}

export class SwaggerUi {
  constructor(private readonly page: Page, private readonly docsUrl: string) {}

  /**
   * Opens the Swagger UI page and waits for its operations. When the API fails to serve its
   * document ("Failed to load API definition" — some apps fail on the first concurrent requests),
   * it reloads once before giving up.
   */
  async open(): Promise<void> {
    const operations = this.page.locator('.swagger-ui .opblock').first();
    const failed = this.page.getByText(/Failed to load API definition/i);
    await this.page.goto(this.docsUrl);
    await expect(operations.or(failed)).toBeVisible({ timeout: 60_000 });
    if (await failed.isVisible()) {
      await this.page.reload();
      await expect(operations).toBeVisible({ timeout: 60_000 });
    }
    await this.readable();
  }

  /** Larger inputs, request body and response JSON: the video is read at its own size, often in a
   *  PR comment, where Swagger UI's 12 px monospace is a blur. */
  private async readable(): Promise<void> {
    await this.page.addStyleTag({ content: `
      .swagger-ui .parameters input, .swagger-ui .parameters select { font-size: 17px !important; }
      .swagger-ui textarea.body-param__text { font-size: 16px !important; line-height: 1.5 !important; min-height: 0 !important; height: auto !important; }
      .swagger-ui .microlight, .swagger-ui .highlight-code pre, .swagger-ui .responses-inner pre { font-size: 16px !important; line-height: 1.5 !important; }
      .swagger-ui .response-col_status { font-size: 20px !important; font-weight: 700 !important; }
      .swagger-ui .live-responses-table .response-col_description pre { max-height: 560px !important; }` }).catch(() => undefined);
  }

  /** Sends `header: value` on every request to `apiBaseUrl`, without showing the value anywhere. */
  async useApiKeyHeader(apiBaseUrl: string, header: string, value: string): Promise<void> {
    await this.page.route(`${apiBaseUrl.replace(/\/$/, '')}/**`, (route) =>
      route.continue({ headers: { ...route.request().headers(), [header.toLowerCase()]: value } }));
  }

  /** The operation block for `method` and the documented `path` (e.g. '/orders/{id}'). */
  operation(method: string, path: string): Locator {
    return this.page
      .locator(`.opblock.opblock-${method.toLowerCase()}`)
      .filter({ has: this.page.locator(`.opblock-summary-path[data-path="${path}"]`) })
      .first();
  }

  /** Expands the operation and switches it to "Try it out". */
  async prepare(method: string, path: string): Promise<{ operation: Locator; executeButton: Locator }> {
    const operation = this.operation(method, path);
    await operation.scrollIntoViewIfNeeded();
    if (!(await operation.evaluate((el) => el.classList.contains('is-open')))) {
      await operation.locator('.opblock-summary').first().click();
    }
    const tryOut = operation.locator('button.try-out__btn');
    if (/try it out/i.test((await tryOut.textContent()) ?? '')) await tryOut.click();
    return { operation, executeButton: operation.locator('button.execute') };
  }

  /** Fills the inputs of a prepared operation. */
  async fill(operation: Locator, call: SwaggerCall): Promise<void> {
    for (const [name, value] of Object.entries(call.params ?? {})) {
      const row = operation.locator(`tr[data-param-name="${name}"]`).first();
      const select = row.locator('select');
      if (await select.count()) {
        // Enums are drop-downs: pick the option by value or by its text. A value the document does not
        // offer (the invalid input a case may be about) cannot be sent from Swagger UI at all.
        const options = await select.first().locator('option').evaluateAll((os) => os.map((o) => ({ value: (o as HTMLOptionElement).value, text: (o.textContent ?? '').trim() })));
        const match = options.find((o) => o.value.toLowerCase() === value.toLowerCase() || o.text.toLowerCase() === value.toLowerCase());
        if (!match) throw new SwaggerValueNotOffered(name, value, options.map((o) => o.text || o.value));
        await select.first().selectOption(match.value);
      } else {
        await row.locator('input').first().fill(value);
      }
    }
    if (call.body !== undefined) {
      await operation.locator('textarea.body-param__text').first().fill(JSON.stringify(call.body, null, 2));
    }
  }

  /** Clicks Execute on a prepared and filled operation and reads the live response. */
  async execute(operation: Locator): Promise<SwaggerResult> {
    const executeButton = operation.locator('button.execute');
    const live = operation.locator('.live-responses-table');
    // Drop the previous response. Only when there is one: clicking a missing button waits out the
    // whole action timeout (30 s per case) before failing.
    const clear = operation.locator('.btn-clear');
    if (await clear.isVisible()) await clear.click();
    await executeButton.click();
    // The header row uses the same classes ("Code", "Details"): read the response row only.
    const statusCell = live.locator('tr.response .response-col_status').first();
    // Swagger UI refuses to send a request with a required parameter missing (often a header the
    // document marks as required): say which one at once instead of waiting for a response.
    const refused = operation.locator('.validation-errors');
    await expect(statusCell.or(refused)).toBeVisible({ timeout: 60_000 });
    if (await refused.isVisible()) {
      throw new Error(`Swagger UI did not send the request: ${(await refused.innerText()).replace(/\s+/g, ' ').trim()}. Pass it in params.`);
    }
    await expect(statusCell).toHaveText(/\d{3}/, { timeout: 60_000 });
    // Bring the answer on screen: the status and the JSON are what the video is for.
    await statusCell.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' })).catch(() => undefined);
    await this.page.evaluate(() => window.scrollBy(0, -90)).catch(() => undefined);
    const status = Number(((await statusCell.textContent()) ?? '').match(/\d{3}/)?.[0]);
    const bodyCell = live.locator('tr.response .response-col_description .microlight, tr.response .response-col_description pre').first();
    const body = (await bodyCell.count()) ? ((await bodyCell.innerText()) ?? '').trim() : '';
    let json: any;
    try {
      json = body ? JSON.parse(body) : undefined;
    } catch {
      json = undefined;
    }
    return { status, body, json, operation, executeButton, statusCell, bodyCell };
  }

  /** prepare + fill + execute in one call, for steps that need no marks before Execute. */
  async call(method: string, path: string, call: SwaggerCall = {}): Promise<SwaggerResult> {
    const { operation } = await this.prepare(method, path);
    await this.fill(operation, call);
    return this.execute(operation);
  }
}
