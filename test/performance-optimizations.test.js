import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { JSDOM } from "jsdom";
import { invalidateDashboardCache, requestHandler } from "../src/server.js";
import { createSession } from "../src/repositories/sessions.js";
import { readStore, writeStore } from "../src/storage.js";

describe("otimizações de carregamento inicial no DOM", () => {
  it("não bloqueia /empenhos com /api/dashboard no boot e carrega gráficos sob demanda ao navegar para /graficos", async () => {
    const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    const dom = new JSDOM(html, { url: "http://localhost/empenhos", pretendToBeVisual: true });
    installDialogPolyfill(dom.window);
    const restoreGlobals = installDomGlobals(dom.window);

    let dashboardCalls = 0;
    let processPageCalls = 0;

    globalThis.fetch = async (input) => {
      const path = String(input);
      if (path === "/auth/session") return jsonResponse({ id: "u-perf", email: "perf@example.com", nome: "Perf", role: "almoxarifado" });
      if (path === "/api/meta") return jsonResponse({ status: ["Enviado para SALC"], filtrosRapidos: [] });
      if (path.startsWith("/api/processes?")) {
        processPageCalls += 1;
        return jsonResponse({ data: [], total: 0, page: 1, limit: 25, totalPages: 1 });
      }
      if (path.startsWith("/api/dashboard")) {
        dashboardCalls += 1;
        return jsonResponse({
          ano: 2026,
          anos: [2026],
          metrics: { processosAtivos: 7, atrasados: 1, aguardandoEntrega: 2, pendentesLiquidacao: 1 },
          charts: { execucaoMensal: [], distribuicaoStatus: [] }
        });
      }
      throw new Error(`Requisição inesperada no teste: ${path}`);
    };

    try {
      await import(`${new URL("../public/app.js", import.meta.url).href}?perf-boot=${Date.now()}`);
      await waitFor(() => processPageCalls === 1);
      assert.equal(dashboardCalls, 0, "boot em /empenhos não deve consultar /api/dashboard");

      dom.window.document.querySelector('[data-section="dashboard"]').click();
      await waitFor(() => dashboardCalls === 1);
      await waitFor(() => dom.window.document.querySelector("#dashboardView").textContent.includes("7"));
    } finally {
      restoreGlobals();
      dom.window.close();
    }
  });

  it("não baixa /api/processes ao abrir /fornecedores e carrega o histórico sob demanda", async () => {
    const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    const dom = new JSDOM(html, { url: "http://localhost/fornecedores", pretendToBeVisual: true });
    installDialogPolyfill(dom.window);
    const restoreGlobals = installDomGlobals(dom.window);

    let suppliersCalls = 0;
    let fullProcessesCalls = 0;

    globalThis.fetch = async (input) => {
      const path = String(input);
      if (path === "/auth/session") return jsonResponse({ id: "u-sup", email: "sup@example.com", nome: "Sup", role: "almoxarifado" });
      if (path === "/api/meta") return jsonResponse({ status: ["Enviado para SALC"], filtrosRapidos: [] });
      if (path === "/api/suppliers") {
        suppliersCalls += 1;
        return jsonResponse([{ razaoSocial: "FORNECEDOR RAPIDO LTDA", cnpj: "12.345.678/0001-99", emails: [], telefones: [], enderecos: [] }]);
      }
      if (path === "/api/processes") {
        fullProcessesCalls += 1;
        return jsonResponse([{
          id: "proc-1",
          numeroProcesso: "PROC-10",
          numeroEmpenho: "2026NE000010",
          fornecedor: "FORNECEDOR RAPIDO LTDA",
          status: "Enviado para SALC",
          materiais: []
        }]);
      }
      throw new Error(`Requisição inesperada no teste: ${path}`);
    };

    try {
      await import(`${new URL("../public/app.js", import.meta.url).href}?perf-suppliers=${Date.now()}`);
      await waitFor(() => suppliersCalls === 1);
      await waitFor(() => dom.window.document.querySelector("#suppliersView").textContent.includes("FORNECEDOR RAPIDO LTDA"));
      assert.equal(fullProcessesCalls, 0, "/fornecedores não deve baixar /api/processes no carregamento inicial");

      dom.window.document.querySelector("[data-supplier-history]").click();
      await waitFor(() => fullProcessesCalls === 1);
      await waitFor(() => dom.window.document.querySelector("#suppliersView").textContent.includes("2026NE000010"));
    } finally {
      restoreGlobals();
      dom.window.close();
    }
  });

  it("invalida o cache de fornecedores após importação e recarrega /api/suppliers ao voltar para /fornecedores", async () => {
    const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    const dom = new JSDOM(html, { url: "http://localhost/fornecedores", pretendToBeVisual: true });
    installDialogPolyfill(dom.window);
    const restoreGlobals = installDomGlobals(dom.window);

    let suppliersCalls = 0;
    let suppliersList = [{ razaoSocial: "FORNECEDOR INICIAL", cnpj: "11.111.111/0001-11", emails: [], telefones: [], enderecos: [] }];

    globalThis.fetch = async (input, options = {}) => {
      const path = String(input);
      if (path === "/auth/session") return jsonResponse({ id: "u-inv", email: "inv@example.com", nome: "Inv", role: "almoxarifado" });
      if (path === "/api/meta") return jsonResponse({ status: ["Enviado para SALC"], filtrosRapidos: [] });
      if (path.startsWith("/api/dashboard")) return jsonResponse({ ano: 2026, anos: [2026], metrics: {}, charts: { execucaoMensal: [], distribuicaoStatus: [] } });
      if (path === "/api/suppliers") {
        suppliersCalls += 1;
        return jsonResponse(suppliersList);
      }
      if (path.startsWith("/api/processes?")) return jsonResponse({ data: [], total: 0, page: 1, limit: 25, totalPages: 1 });
      if (path === "/api/processes") return jsonResponse([]);
      if (path === "/api/audit") return jsonResponse([]);
      if (path === "/api/integrations/portal-transparencia/sync" && options.method === "POST") {
        suppliersList = [
          ...suppliersList,
          { razaoSocial: "FORNECEDOR NOVO PORTAL", cnpj: "99.999.999/0001-99", emails: [], telefones: [], enderecos: [] }
        ];
        return jsonResponse({ ok: true, consultados: 1, originais: 1, importados: 1, ignoradosDuplicados: 0, ignoradosOutros: 0, empenhosImportados: ["2026NE000500"] });
      }
      throw new Error(`Requisição inesperada no teste: ${path}`);
    };

    try {
      await import(`${new URL("../public/app.js", import.meta.url).href}?perf-suppliers-invalidation=${Date.now()}`);
      await waitFor(() => suppliersCalls === 1);
      await waitFor(() => dom.window.document.querySelector("#suppliersView").textContent.includes("FORNECEDOR INICIAL"));

      dom.window.document.querySelector('[data-section="processes"]').click();
      await waitFor(() => !dom.window.document.querySelector("#processListView").classList.contains("hidden"));

      dom.window.document.querySelector("#syncPortalProcessesButton").click();
      dom.window.document.querySelector("#portalSyncStartDate").value = "2026-04-10";
      dom.window.document.querySelector("#portalSyncEndDate").value = "2026-04-10";
      dom.window.document.querySelector("#portalSyncForm").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await waitFor(() => dom.window.document.querySelector("#appStatus").textContent.includes("1 novo(s) empenho(s) importado(s)"));

      dom.window.document.querySelector('[data-section="suppliers"]').click();
      await waitFor(() => suppliersCalls === 2);
      await waitFor(() => dom.window.document.querySelector("#suppliersView").textContent.includes("FORNECEDOR NOVO PORTAL"));
    } finally {
      restoreGlobals();
      dom.window.close();
    }
  });
});

describe("otimizações de backend (/api/audit, /api/suppliers, /api/dashboard)", () => {
  it("aplica limit em /api/audit, inclui fornecedores de empenhos em /api/suppliers e atende /api/dashboard?ano", async () => {
    const store = await readStore();
    const backupUsuarios = structuredClone(store.usuarios);
    const backupProcessos = structuredClone(store.processos);
    const backupFornecedores = structuredClone(store.fornecedores);
    const backupAuditoria = structuredClone(store.auditoria);

    store.usuarios = [{ id: "u-admin-perf", nome: "Admin Perf", email: "admin-perf@example.com", role: "admin", ativo: true }];
    store.fornecedores = [{ id: "s1", razaoSocial: "FORNECEDOR CADASTRADO", cnpj: "11.111.111/0001-11", emails: [], telefones: [], enderecos: [] }];
    store.processos = [
      {
        id: "p-perf-1",
        numeroProcesso: "PROC-2025",
        numeroEmpenho: "2025NE000001",
        fornecedor: "FORNECEDOR SOMENTE PROCESSO",
        cnpj: "",
        dataEnvioFornecedor: "2025-06-15",
        status: "Empenho enviado ao fornecedor",
        tipoObjeto: "material",
        acompanhamentoServico: "entrega",
        materiais: [{ id: "m1", descricao: "Item", valorUnitario: 250, quantidade: 2 }],
        documentos: {},
        versao: 1,
        inativo: false
      },
      {
        id: "p-perf-2",
        numeroProcesso: "PROC-2024",
        numeroEmpenho: "2024NE000002",
        fornecedor: "FORNECEDOR SOMENTE PROCESSO",
        cnpj: "22.222.222/0001-22",
        dataEnvioFornecedor: "2024-06-15",
        status: "Pago",
        dataEntrega: "2024-06-20",
        dataEnvioLiquidacao: "2024-06-21",
        dataLiquidacao: "2024-06-22",
        dataPagamento: "2024-06-25",
        tipoObjeto: "material",
        acompanhamentoServico: "entrega",
        materiais: [{ id: "m2", descricao: "Item 2", valorUnitario: 100, quantidade: 1 }],
        documentos: {},
        versao: 1,
        inativo: false
      }
    ];
    store.auditoria = [
      { id: "a1", processoId: "p-perf-1", usuario: "Admin", acao: "A1", detalhes: "1", criadoEm: "2026-04-03T10:00:00.000Z" },
      { id: "a2", processoId: "p-perf-1", usuario: "Admin", acao: "A2", detalhes: "2", criadoEm: "2026-04-02T10:00:00.000Z" },
      { id: "a3", processoId: "p-perf-1", usuario: "Admin", acao: "A3", detalhes: "3", criadoEm: "2026-04-01T10:00:00.000Z" }
    ];
    await writeStore(store);
    invalidateDashboardCache();

    const token = await createSession("u-admin-perf");
    const headers = { authorization: `Bearer ${token}` };

    try {
      const limitedAudit = await invokeRequest({ method: "GET", path: "/api/audit?limit=2", headers });
      assert.equal(limitedAudit.statusCode, 200);
      assert.equal(limitedAudit.json().length, 2);

      const fullAudit = await invokeRequest({ method: "GET", path: "/api/audit", headers });
      assert.equal(fullAudit.statusCode, 200);
      assert.equal(fullAudit.json().length, 3);

      const suppliersWithProcess = await invokeRequest({ method: "GET", path: "/api/suppliers", headers });
      assert.equal(suppliersWithProcess.statusCode, 200);
      const supplierList = suppliersWithProcess.json();
      const names = supplierList.map((item) => item.razaoSocial);
      assert.equal(names.includes("FORNECEDOR CADASTRADO"), true);
      assert.equal(names.includes("FORNECEDOR SOMENTE PROCESSO"), true);
      assert.equal(
        supplierList.find((item) => item.razaoSocial === "FORNECEDOR SOMENTE PROCESSO")?.cnpj,
        "22.222.222/0001-22"
      );

      const suppliersOnlyRegistered = await invokeRequest({ method: "GET", path: "/api/suppliers?includeFromProcesses=false", headers });
      assert.equal(suppliersOnlyRegistered.statusCode, 200);
      assert.deepEqual(suppliersOnlyRegistered.json().map((item) => item.razaoSocial), ["FORNECEDOR CADASTRADO"]);

      const dashboard2025 = await invokeRequest({ method: "GET", path: "/api/dashboard?ano=2025", headers });
      assert.equal(dashboard2025.statusCode, 200);
      assert.equal(dashboard2025.json().ano, 2025);
      assert.equal(dashboard2025.json().metrics.processosAtivos, 1);
      assert.equal(dashboard2025.json().metrics.valorEmpenhado, 500);
    } finally {
      const latest = await readStore();
      latest.usuarios = backupUsuarios;
      latest.processos = backupProcessos;
      latest.fornecedores = backupFornecedores;
      latest.auditoria = backupAuditoria;
      await writeStore(latest);
      invalidateDashboardCache();
    }
  });
});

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

async function waitFor(predicate, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("A operação de teste não concluiu no prazo.");
}

async function invokeRequest({ method = "GET", path = "/", headers = {}, body = "" }) {
  const req = Readable.from(body ? [body] : []);
  req.method = method;
  req.url = path;
  req.headers = { host: "localhost", ...headers };
  req.socket = { remoteAddress: "127.0.0.1" };
  const chunks = [];
  const resHeaders = {};
  const response = {
    statusCode: 0,
    headers: resHeaders,
    body: Buffer.alloc(0),
    setHeader(name, value) {
      resHeaders[String(name).toLowerCase()] = value;
    },
    writeHead(statusCode, responseHeaders = {}) {
      this.statusCode = statusCode;
      for (const [name, value] of Object.entries(responseHeaders)) {
        resHeaders[String(name).toLowerCase()] = value;
      }
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      this.body = Buffer.concat(chunks);
    },
    text() {
      return this.body.toString("utf8");
    },
    json() {
      return JSON.parse(this.text());
    }
  };
  await requestHandler(req, response);
  return response;
}
