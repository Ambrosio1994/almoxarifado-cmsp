import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

describe("busca manual de empenhos do Portal da Transparência no DOM", () => {
  it("exibe botão para almoxarifado, valida período, chama API e recarrega a lista", async () => {
    const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true });
    installDialogPolyfill(dom.window);
    const restoreGlobals = installDomGlobals(dom.window);

    let syncPayload = null;
    let pageRequests = 0;
    let processes = [
      { id: "p1", numeroProcesso: "PROC-1", numeroEmpenho: "2026NE000001", fornecedor: "Inicial", status: "Enviado para SALC", materiais: [] }
    ];

    globalThis.fetch = async (input, options = {}) => {
      const path = String(input);
      if (path === "/auth/session") return jsonResponse({ id: "u-almox", email: "almox@example.com", nome: "Almox", role: "almoxarifado" });
      if (path === "/api/meta") return jsonResponse({ status: ["Enviado para SALC"], filtrosRapidos: [] });
      if (path.startsWith("/api/dashboard")) return jsonResponse(dashboardPayload());
      if (path.startsWith("/api/processes?")) {
        pageRequests += 1;
        return jsonResponse({ data: processes, total: processes.length, page: 1, limit: 25, totalPages: 1 });
      }
      if (path === "/api/processes") return jsonResponse(processes);
      if (path === "/api/suppliers") return jsonResponse([]);
      if (path === "/api/audit") return jsonResponse([]);
      if (path === "/api/integrations/portal-transparencia/sync" && options.method === "POST") {
        syncPayload = JSON.parse(options.body);
        processes = [
          { id: "p2", numeroProcesso: "PROC-2", numeroEmpenho: "2026NE000999", fornecedor: "Fornecedor Portal", status: "Enviado para SALC", materiais: [] },
          ...processes
        ];
        return jsonResponse({
          ok: true,
          consultados: 3,
          originais: 2,
          importados: 1,
          ignoradosDuplicados: 1,
          ignoradosSemFiltroObservacao: 1,
          ignoradosOutros: 1,
          empenhosImportados: ["2026NE000999"]
        });
      }
      throw new Error(`Requisição inesperada no teste: ${path}`);
    };

    try {
      await import(`${new URL("../public/app.js", import.meta.url).href}?portal-almox=${Date.now()}`);
      dom.window.document.querySelector('[data-section="processes"]').click();
      await waitFor(() => pageRequests === 1);

      const syncButton = dom.window.document.querySelector("#syncPortalProcessesButton");
      assert.equal(syncButton.classList.contains("hidden"), false);

      syncButton.click();
      const dialog = dom.window.document.querySelector("#portalSyncDialog");
      const startInput = dom.window.document.querySelector("#portalSyncStartDate");
      const endInput = dom.window.document.querySelector("#portalSyncEndDate");
      const form = dom.window.document.querySelector("#portalSyncForm");
      const message = dom.window.document.querySelector("#portalSyncMessage");

      assert.equal(dialog.open, true);
      assert.match(startInput.value, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(endInput.value, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(startInput.value <= endInput.value, true);

      // Validação client-side quando data inicial > data final
      startInput.value = "2026-04-15";
      endInput.value = "2026-04-10";
      submit(dom.window, form);
      assert.match(message.textContent, /posterior/i);
      assert.equal(syncPayload, null);

      // Submissão válida
      startInput.value = "2026-04-10";
      endInput.value = "2026-04-12";
      submit(dom.window, form);

      await waitFor(() => syncPayload !== null);
      await waitFor(() => pageRequests >= 2);
      await waitFor(() => !dialog.open);

      assert.deepEqual(syncPayload, { dataInicio: "2026-04-10", dataFim: "2026-04-12" });
      assert.match(dom.window.document.querySelector("#appStatus").textContent, /1 novo\(s\) empenho\(s\) importado\(s\)/);
      assert.match(dom.window.document.querySelector("#processTable").textContent, /2026NE000999/);
    } finally {
      restoreGlobals();
      dom.window.close();
    }
  });

  it("oculta o botão Buscar novos empenhos para o perfil auditor", async () => {
    const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true });
    installDialogPolyfill(dom.window);
    const restoreGlobals = installDomGlobals(dom.window);

    let sessionLoaded = false;
    globalThis.fetch = async (input) => {
      const path = String(input);
      if (path === "/auth/session") {
        sessionLoaded = true;
        return jsonResponse({ id: "u-auditor", email: "auditor@example.com", nome: "Auditor", role: "auditor" });
      }
      if (path === "/api/meta") return jsonResponse({ status: ["Enviado para SALC"], filtrosRapidos: [] });
      if (path.startsWith("/api/dashboard")) return jsonResponse(dashboardPayload());
      if (path.startsWith("/api/processes?")) return jsonResponse({ data: [], total: 0, page: 1, limit: 25, totalPages: 1 });
      if (path === "/api/processes") return jsonResponse([]);
      if (path === "/api/suppliers") return jsonResponse([]);
      if (path === "/api/audit") return jsonResponse([]);
      throw new Error(`Requisição inesperada no teste: ${path}`);
    };

    try {
      await import(`${new URL("../public/app.js", import.meta.url).href}?portal-auditor=${Date.now()}`);
      await waitFor(() => sessionLoaded);
      await waitFor(() => dom.window.document.querySelector("#syncPortalProcessesButton").classList.contains("hidden"));
      assert.equal(dom.window.document.querySelector("#syncPortalProcessesButton").classList.contains("hidden"), true);
    } finally {
      restoreGlobals();
      dom.window.close();
    }
  });
});

function dashboardPayload() {
  return { ano: 2026, anos: [2026], metrics: {}, charts: { execucaoMensal: [], distribuicaoStatus: [] } };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function installDialogPolyfill(window) {
  for (const dialog of window.document.querySelectorAll("dialog")) {
    dialog.showModal = function showModal() { this.open = true; };
    dialog.close = function close() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  }
}

function installDomGlobals(window) {
  const values = { window, document: window.document, FormData: window.FormData, localStorage: window.localStorage, location: window.location, alert: () => {}, confirm: () => true };
  const previous = new Map();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, Object.hasOwn(globalThis, key) ? globalThis[key] : undefined);
    globalThis[key] = value;
  }
  previous.set("fetch", globalThis.fetch);
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  };
}

function submit(window, form) {
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
}

async function waitFor(predicate, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("A interface não completou a operação no prazo.");
}
