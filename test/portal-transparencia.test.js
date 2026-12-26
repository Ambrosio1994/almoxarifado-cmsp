import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import {
  defaultAutomatedDateRange,
  enumerateDateRange,
  extractCommitmentNumber,
  fetchEmpenhosPorPeriodo,
  formatDateBr,
  isOriginalEmpenhoDocument,
  mapPortalDocumentToProcessInput,
  matchesObservacaoFilter,
  msUntilNextDailyRun,
  nextDailyRunTarget,
  parseBrazilianNumber,
  parseDateBrToIso,
  resolvePortalTransparenciaConfig
} from "../src/integrations/portal-transparencia.js";
import { requestHandler, syncPortalTransparenciaEmpenhos } from "../src/server.js";
import { createSession } from "../src/repositories/sessions.js";
import { readStore, writeStore } from "../src/storage.js";

describe("integração Portal da Transparência - helpers", () => {
  it("resolve configuração padrão e valida obrigatoriedade de chave e UG de 6 dígitos", () => {
    const empty = resolvePortalTransparenciaConfig({});
    assert.equal(empty.configured, false);
    assert.equal(empty.gestao, "00001");
    assert.equal(empty.observacaoFilter, "CMSP");
    assert.equal(empty.syncHour, 8);
    assert.equal(empty.syncMinute, 0);

    const invalidUg = resolvePortalTransparenciaConfig({
      PORTAL_TRANSPARENCIA_API_KEY: "secret-key",
      PORTAL_TRANSPARENCIA_UG: "1604"
    });
    assert.equal(invalidUg.configured, false);

    const valid = resolvePortalTransparenciaConfig({
      PORTAL_TRANSPARENCIA_API_KEY: "secret-key",
      PORTAL_TRANSPARENCIA_UG: "160492",
      PORTAL_TRANSPARENCIA_GESTAO: "00001"
    });
    assert.equal(valid.configured, true);
    assert.equal(valid.unidadeGestora, "160492");
    assert.equal(valid.observacaoFilter, "CMSP");

    const disabledFilter = resolvePortalTransparenciaConfig({
      PORTAL_TRANSPARENCIA_API_KEY: "secret-key",
      PORTAL_TRANSPARENCIA_UG: "160492",
      PORTAL_TRANSPARENCIA_OBSERVACAO_FILTER: ""
    });
    assert.equal(disabledFilter.observacaoFilter, "");
  });

  it("calcula janela automática de ontem até hoje no fuso de Brasília", () => {
    const range = defaultAutomatedDateRange(new Date("2026-04-20T11:00:00Z"), "America/Sao_Paulo");
    assert.deepEqual(range, { dataInicio: "2026-04-19", dataFim: "2026-04-20" });
  });

  it("enumera datas válidas e rejeita intervalos inválidos, invertidos, futuros ou acima do limite", () => {
    assert.deepEqual(
      enumerateDateRange("2026-04-18", "2026-04-20", { today: "2026-04-20", maxRangeDays: 31 }),
      ["2026-04-18", "2026-04-19", "2026-04-20"]
    );

    assert.throws(
      () => enumerateDateRange("2026-04-21", "2026-04-20", { today: "2026-04-25" }),
      (error) => error.statusCode === 400
    );
    assert.throws(
      () => enumerateDateRange("2026-04-20", "2026-04-21", { today: "2026-04-20" }),
      (error) => error.statusCode === 400
    );
    assert.throws(
      () => enumerateDateRange("2026-03-01", "2026-04-15", { today: "2026-04-20", maxRangeDays: 31 }),
      (error) => error.statusCode === 400
    );
    assert.throws(
      () => enumerateDateRange("invalida", "2026-04-20", { today: "2026-04-20" }),
      (error) => error.statusCode === 400
    );
  });

  it("converte datas entre ISO e formato brasileiro", () => {
    assert.equal(formatDateBr("2026-04-20"), "20/04/2026");
    assert.equal(parseDateBrToIso("20/04/2026"), "2026-04-20");
    assert.equal(parseDateBrToIso("2026-04-20T10:00:00Z"), "2026-04-20");
    assert.equal(parseDateBrToIso("31/02/2026"), "");
  });

  it("calcula corretamente o tempo até a próxima execução diária às 08:00 em America/Sao_Paulo", () => {
    // 07:30 BRT = 10:30 UTC -> faltam 30 min (1_800_000 ms)
    assert.equal(
      msUntilNextDailyRun(new Date("2026-04-20T10:30:00Z"), 8, 0, "America/Sao_Paulo"),
      30 * 60 * 1000
    );
    // 08:00 BRT = 11:00 UTC -> agenda para o dia seguinte (24h)
    assert.equal(
      msUntilNextDailyRun(new Date("2026-04-20T11:00:00Z"), 8, 0, "America/Sao_Paulo"),
      24 * 60 * 60 * 1000
    );
    // 08:05 BRT = 11:05 UTC -> agenda para o dia seguinte (23h55m)
    assert.equal(
      msUntilNextDailyRun(new Date("2026-04-20T11:05:00Z"), 8, 0, "America/Sao_Paulo"),
      (23 * 60 + 55) * 60 * 1000
    );
    // Reagendamento após execução às 08:00:00.050 BRT ou despertando cedo às 07:59:59.900 BRT com minLeadMs=60s:
    // deve apontar exatamente para 08:00:00.000 BRT do dia seguinte (2026-04-21T11:00:00.000Z), sem drift.
    const justAfter = new Date("2026-04-20T11:00:00.050Z");
    const targetAfter = nextDailyRunTarget(justAfter, 8, 0, "America/Sao_Paulo", { minLeadMs: 60_000 });
    assert.equal(targetAfter.nextRunAt, "2026-04-21T11:00:00.000Z");
    assert.equal(targetAfter.delayMs, Date.parse("2026-04-21T11:00:00.000Z") - justAfter.getTime());

    const slightlyEarly = new Date("2026-04-20T10:59:59.900Z");
    const targetEarly = nextDailyRunTarget(slightlyEarly, 8, 0, "America/Sao_Paulo", { minLeadMs: 60_000 });
    assert.equal(targetEarly.nextRunAt, "2026-04-21T11:00:00.000Z");
    assert.equal(targetEarly.delayMs, Date.parse("2026-04-21T11:00:00.000Z") - slightlyEarly.getTime());
  });

  it("converte números brasileiros e extrai número do empenho / espécie / filtro de observação", () => {
    assert.equal(parseBrazilianNumber("1.234,56"), 1234.56);
    assert.equal(parseBrazilianNumber("R$ 2.500,00"), 2500);
    assert.equal(parseBrazilianNumber(450.5), 450.5);
    assert.equal(parseBrazilianNumber("-"), 0);
    assert.equal(parseBrazilianNumber("-10,00"), 0);

    assert.equal(extractCommitmentNumber({ documentoResumido: "2026NE000123" }), "2026NE000123");
    assert.equal(extractCommitmentNumber({ documento: "160492000012026NE000456" }), "2026NE000456");
    assert.equal(extractCommitmentNumber({ documentoResumido: "2026OB000123" }), "");

    assert.equal(isOriginalEmpenhoDocument({ documentoResumido: "2026NE000123", especie: "Original" }), true);
    assert.equal(isOriginalEmpenhoDocument({ documentoResumido: "2026NE000123", especie: "Não se aplica" }), true);
    assert.equal(isOriginalEmpenhoDocument({ documentoResumido: "2026NE000123", especie: "" }), true);
    assert.equal(isOriginalEmpenhoDocument({ documentoResumido: "2026NE000123", especie: "Reforço" }), false);
    assert.equal(isOriginalEmpenhoDocument({ documentoResumido: "2026NE000123", especie: "Anulação" }), false);

    assert.equal(matchesObservacaoFilter({ observacao: "Aquisição de material de expediente CMSP" }, "CMSP"), true);
    assert.equal(matchesObservacaoFilter({ observacao: "Serviço de manutenção cmsp 2026" }, "CMSP"), true);
    assert.equal(matchesObservacaoFilter({ observacao: "Material para outra unidade" }, "CMSP"), false);
    assert.equal(matchesObservacaoFilter({ observacao: "" }, "CMSP"), false);
    assert.equal(matchesObservacaoFilter({ observacao: "" }, ""), true);
  });

  it("mapeia documento do Portal respeitando limites do esquema", () => {
    const mapped = mapPortalDocumentToProcessInput({
      documentoResumido: "2026NE000777",
      processo: "64253.001234/2026-11",
      nomeFavorecido: "FORNECEDOR EXEMPLO LTDA ".repeat(6),
      codigoFavorecido: "12.345.678/0001-99",
      data: "19/04/2026",
      observacao: "Aquisição de material CMSP ".repeat(6),
      valor: "3.450,75"
    }, { today: "2026-04-20" });

    assert.equal(mapped.numeroEmpenho, "2026NE000777");
    assert.equal(mapped.numeroProcesso, "64253.001234/2026-11");
    assert.equal(mapped.fornecedor.length <= 100, true);
    assert.equal(mapped.cnpj, "12.345.678/0001-99");
    assert.equal(mapped.tipoObjeto, "material");
    assert.equal(mapped.acompanhamentoServico, "entrega");
    assert.equal(mapped.dataProcesso, "2026-04-19");
    assert.equal(mapped.materiais.length, 1);
    assert.equal(mapped.materiais[0].descricao.length <= 100, true);
    assert.equal(mapped.materiais[0].valorUnitario, 3450.75);
    assert.equal(mapped.materiais[0].quantidade, 1);

    // Sanitização de placeholders em processo ("-" e "Sem informação")
    assert.equal(mapPortalDocumentToProcessInput({ documentoResumido: "2026NE000778", processo: "-" }).numeroProcesso, "");
    assert.equal(mapPortalDocumentToProcessInput({ documentoResumido: "2026NE000779", processo: "Sem informação" }).numeroProcesso, "");
    assert.equal(mapPortalDocumentToProcessInput({ documentoResumido: "2026NE000780", processo: "64253001234202611" }).numeroProcesso, "64253.001234/2026-11");
  });
});

describe("integração Portal da Transparência - cliente HTTP", () => {
  it("pagina múltiplos dias/páginas enviando chave-api-dados e nunca vaza segredo em erros", async () => {
    const secretKey = "SUPER-SECRET-PORTAL-KEY-999";
    const config = resolvePortalTransparenciaConfig({
      PORTAL_TRANSPARENCIA_API_KEY: secretKey,
      PORTAL_TRANSPARENCIA_UG: "160492",
      PORTAL_TRANSPARENCIA_GESTAO: "00001"
    });
    const calls = [];
    const fetchMock = async (url, options) => {
      calls.push({ url, headers: options.headers });
      const parsed = new URL(url);
      const day = parsed.searchParams.get("dataEmissao");
      const page = Number(parsed.searchParams.get("pagina"));
      if (day === "19/04/2026" && page === 1) {
        return jsonResponse([{ documento: "160492000012026NE000101", documentoResumido: "2026NE000101" }]);
      }
      if (day === "19/04/2026" && page === 2) {
        return jsonResponse([{ documento: "160492000012026NE000102", documentoResumido: "2026NE000102" }]);
      }
      if (day === "19/04/2026" && page === 3) {
        return jsonResponse([]);
      }
      if (day === "20/04/2026" && page === 1) {
        return jsonResponse([{ documento: "160492000012026NE000103", documentoResumido: "2026NE000103" }]);
      }
      return jsonResponse([]);
    };

    const result = await fetchEmpenhosPorPeriodo({
      dataInicio: "2026-04-19",
      dataFim: "2026-04-20",
      config,
      fetchImpl: fetchMock,
      today: "2026-04-20"
    });

    assert.deepEqual(result.diasConsultados, ["2026-04-19", "2026-04-20"]);
    assert.equal(result.documentos.length, 3);
    assert.equal(calls[0].headers["chave-api-dados"], secretKey);
    assert.match(calls[0].url, /unidadeGestora=160492/);
    assert.match(calls[0].url, /gestao=00001/);
    assert.match(calls[0].url, /fase=1/);

    for (const [status, expectedCode] of [[401, 502], [429, 429], [500, 502]]) {
      await assert.rejects(
        () => fetchEmpenhosPorPeriodo({
          dataInicio: "2026-04-20",
          dataFim: "2026-04-20",
          config,
          fetchImpl: async () => ({ ok: false, status, json: async () => ({}) }),
          today: "2026-04-20"
        }),
        (error) => error.statusCode === expectedCode && !String(error.message).includes(secretKey)
      );
    }
  });

  it("tenta novamente uma vez em erro transitório de rede e conclui na segunda tentativa", async () => {
    const config = resolvePortalTransparenciaConfig({
      PORTAL_TRANSPARENCIA_API_KEY: "retry-test-key",
      PORTAL_TRANSPARENCIA_UG: "160492",
      PORTAL_TRANSPARENCIA_GESTAO: "00001"
    });
    let attempts = 0;
    const fetchMock = async (url) => {
      const page = Number(new URL(url).searchParams.get("pagina"));
      if (page === 1) {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError("fetch failed: ECONNRESET");
        }
        return jsonResponse([{ documento: "160492000012026NE000022", documentoResumido: "2026NE000022", especie: "Não se aplica" }]);
      }
      return jsonResponse([]);
    };

    const result = await fetchEmpenhosPorPeriodo({
      dataInicio: "2026-04-20",
      dataFim: "2026-04-20",
      config,
      fetchImpl: fetchMock,
      today: "2026-04-20",
      retryDelayMs: 0
    });
    assert.equal(attempts, 2);
    assert.equal(result.documentos.length, 1);
    assert.equal(result.documentos[0].documentoResumido, "2026NE000022");
  });
});

describe("integração Portal da Transparência - sincronização e rotas HTTP", () => {
  it("importa apenas empenhos Originais com CMSP na observação, cria auditoria e evita duplicados", async () => {
    const store = await readStore();
    const backupProcessos = structuredClone(store.processos);
    const backupAuditoria = structuredClone(store.auditoria);
    store.processos = [
      {
        id: "existing-ne-1",
        numeroProcesso: "64253.000001/2026-01",
        numeroEmpenho: "2026NE000200",
        fornecedor: "Empresa Já Cadastrada",
        cnpj: "11.111.111/0001-11",
        tipoObjeto: "material",
        acompanhamentoServico: "entrega",
        materiais: [{ id: "m1", descricao: "Item existente", valorUnitario: 100, quantidade: 1 }],
        status: "Enviado para SALC",
        documentos: {},
        criadoEm: "2026-04-01T10:00:00.000Z",
        atualizadoEm: "2026-04-01T10:00:00.000Z",
        criadoPor: "Operador",
        versao: 1,
        inativo: false
      }
    ];
    store.auditoria = [];
    await writeStore(store);

    const config = resolvePortalTransparenciaConfig({
      PORTAL_TRANSPARENCIA_API_KEY: "test-portal-secret",
      PORTAL_TRANSPARENCIA_UG: "160492",
      PORTAL_TRANSPARENCIA_GESTAO: "00001"
    });

    const portalPayload = [
      {
        documento: "160492000012026NE000201",
        documentoResumido: "2026NE000201",
        especie: "Original",
        processo: "-",
        data: "10/04/2026",
        nomeFavorecido: "FORNECEDOR ALPHA LTDA",
        codigoFavorecido: "12.345.678/0001-99",
        observacao: "Aquisição de papel A4 para o CMSP",
        valor: "1.500,00"
      },
      {
        documento: "160492000012026NE000202",
        documentoResumido: "2026NE000202",
        especie: "Não se aplica",
        fase: "Empenho",
        numeroProcesso: "64217001515202611",
        data: "10/04/2026",
        nomeFavorecido: "FORNECEDOR BETA LTDA",
        codigoFavorecido: "22.222.222/0001-22",
        observacao: "AQUISIÇÃO DE MATERIAL DO CMSP SETOR ALMOXARIFADO",
        valor: "1.889,99"
      },
      {
        documento: "160492000012026NE000203",
        documentoResumido: "2026NE000203",
        especie: "Original",
        data: "10/04/2026",
        nomeFavorecido: "FORNECEDOR OUTRA UNIDADE",
        codigoFavorecido: "33.333.333/0001-33",
        observacao: "Aquisição de material para 2o Batalhao",
        valor: "999,00"
      },
      {
        documento: "160492000012026NE000204",
        documentoResumido: "2026NE000204",
        especie: "Original",
        data: "10/04/2026",
        nomeFavorecido: "FORNECEDOR SEM OBS",
        codigoFavorecido: "44.444.444/0001-44",
        observacao: "",
        valor: "200,00"
      },
      {
        documento: "160492000012026NE000205",
        documentoResumido: "2026NE000205",
        especie: "Reforço",
        data: "10/04/2026",
        nomeFavorecido: "FORNECEDOR REFORCO",
        observacao: "Reforço CMSP",
        valor: "300,00"
      },
      {
        documento: "160492000012026NE000206",
        documentoResumido: "2026NE000206",
        especie: "Anulação",
        data: "10/04/2026",
        nomeFavorecido: "FORNECEDOR ANULACAO",
        observacao: "Anulação CMSP",
        valor: "100,00"
      },
      {
        documento: "160492000012026NE000200",
        documentoResumido: "2026NE000200",
        especie: "Original",
        data: "10/04/2026",
        nomeFavorecido: "Empresa Já Cadastrada",
        observacao: "Duplicado existente CMSP",
        valor: "100,00"
      },
      {
        documento: "160492000012026NE000201-DUP",
        documentoResumido: "2026NE000201",
        especie: "Original",
        data: "10/04/2026",
        nomeFavorecido: "FORNECEDOR ALPHA LTDA",
        observacao: "Duplicado no mesmo lote CMSP",
        valor: "1.500,00"
      }
    ];

    const fetchMock = async (url) => {
      const page = Number(new URL(url).searchParams.get("pagina"));
      return jsonResponse(page === 1 ? portalPayload : []);
    };

    try {
      const summary = await syncPortalTransparenciaEmpenhos({
        dataInicio: "2026-04-10",
        dataFim: "2026-04-10",
        actor: { usuario: "Operador Almox", usuarioEmail: "almox@example.com", usuarioId: "u-almox" },
        source: "manual",
        config,
        fetchImpl: fetchMock,
        now: new Date("2026-04-15T12:00:00Z")
      });

      assert.equal(summary.ok, true);
      assert.equal(summary.consultados, 8);
      assert.equal(summary.originais, 6);
      assert.equal(summary.importados, 2);
      assert.equal(summary.ignoradosDuplicados, 2);
      assert.equal(summary.ignoradosSemFiltroObservacao, 2);
      assert.equal(summary.ignoradosOutros, 4);
      assert.deepEqual(summary.empenhosImportados, ["2026NE000201", "2026NE000202"]);

      const updatedStore = await readStore();
      assert.equal(updatedStore.processos.length, 3);
      const imported201 = updatedStore.processos.find((item) => item.numeroEmpenho === "2026NE000201");
      const imported202 = updatedStore.processos.find((item) => item.numeroEmpenho === "2026NE000202");
      assert.equal(imported201.status, "Enviado para SALC");
      assert.equal(imported202.status, "Enviado para SALC");
      assert.equal(imported201.numeroProcesso, "");
      assert.equal(imported202.numeroProcesso, "64217.001515/2026-11");
      assert.equal(imported201.materiais[0].valorUnitario, 1500);
      assert.equal(imported202.materiais[0].valorUnitario, 1889.99);
      assert.equal(updatedStore.processos.some((item) => item.numeroEmpenho === "2026NE000203"), false);
      assert.equal(updatedStore.processos.some((item) => item.numeroEmpenho === "2026NE000204"), false);
      assert.equal(updatedStore.processos.some((item) => item.numeroEmpenho === "2026NE000205"), false);
      assert.equal(updatedStore.processos.some((item) => item.numeroEmpenho === "2026NE000206"), false);

      assert.equal(updatedStore.auditoria.length, 2);
      assert.equal(updatedStore.auditoria[0].acao, "Importacao Portal da Transparencia");

      // Reexecução idempotente
      const secondRun = await syncPortalTransparenciaEmpenhos({
        dataInicio: "2026-04-10",
        dataFim: "2026-04-10",
        actor: { usuario: "Operador Almox", usuarioEmail: "almox@example.com", usuarioId: "u-almox" },
        source: "manual",
        config,
        fetchImpl: fetchMock,
        now: new Date("2026-04-15T12:00:00Z")
      });
      assert.equal(secondRun.importados, 0);
      assert.equal(secondRun.ignoradosDuplicados, 4);
    } finally {
      const latest = await readStore();
      latest.processos = backupProcessos;
      latest.auditoria = backupAuditoria;
      await writeStore(latest);
    }
  });

  it("aplica autenticação, autorização por perfil e nunca expõe apiKey nas rotas HTTP", async () => {
    const store = await readStore();
    const backupUsuarios = structuredClone(store.usuarios);
    const backupProcessos = structuredClone(store.processos);
    const backupAuditoria = structuredClone(store.auditoria);
    const savedEnv = {
      PORTAL_TRANSPARENCIA_API_KEY: process.env.PORTAL_TRANSPARENCIA_API_KEY,
      PORTAL_TRANSPARENCIA_UG: process.env.PORTAL_TRANSPARENCIA_UG,
      PORTAL_TRANSPARENCIA_GESTAO: process.env.PORTAL_TRANSPARENCIA_GESTAO,
      PORTAL_TRANSPARENCIA_OBSERVACAO_FILTER: process.env.PORTAL_TRANSPARENCIA_OBSERVACAO_FILTER
    };
    const originalFetch = globalThis.fetch;

    store.usuarios = [
      { id: "u-admin", nome: "Admin", email: "admin-portal@example.com", role: "admin", ativo: true },
      { id: "u-almox", nome: "Almox", email: "almox-portal@example.com", role: "almoxarifado", ativo: true },
      { id: "u-auditor", nome: "Auditor", email: "auditor-portal@example.com", role: "auditor", ativo: true }
    ];
    store.processos = [];
    store.auditoria = [];
    await writeStore(store);

    const adminToken = await createSession("u-admin");
    const almoxToken = await createSession("u-almox");
    const auditorToken = await createSession("u-auditor");

    try {
      // Sem autenticação -> 401
      const unauthStatus = await invokeRequest({ method: "GET", path: "/api/integrations/portal-transparencia/status" });
      assert.equal(unauthStatus.statusCode, 401);
      const unauthSync = await invokeRequest({ method: "POST", path: "/api/integrations/portal-transparencia/sync", body: JSON.stringify({ dataInicio: "2026-04-10", dataFim: "2026-04-10" }) });
      assert.equal(unauthSync.statusCode, 401);

      // Auditor bloqueado em POST -> 403
      const auditorSync = await postJson("/api/integrations/portal-transparencia/sync", auditorToken, {
        dataInicio: "2026-04-10",
        dataFim: "2026-04-10"
      });
      assert.equal(auditorSync.statusCode, 403);

      // Não configurado -> 503
      delete process.env.PORTAL_TRANSPARENCIA_API_KEY;
      delete process.env.PORTAL_TRANSPARENCIA_UG;
      const unconfigured = await postJson("/api/integrations/portal-transparencia/sync", almoxToken, {
        dataInicio: "2026-04-10",
        dataFim: "2026-04-10"
      });
      assert.equal(unconfigured.statusCode, 503);

      // Configurado: status não expõe apiKey
      process.env.PORTAL_TRANSPARENCIA_API_KEY = "SEGREDO-NUNCA-EXPOR";
      process.env.PORTAL_TRANSPARENCIA_UG = "160492";
      process.env.PORTAL_TRANSPARENCIA_GESTAO = "00001";

      const statusRes = await invokeRequest({
        method: "GET",
        path: "/api/integrations/portal-transparencia/status",
        headers: { authorization: `Bearer ${almoxToken}` }
      });
      assert.equal(statusRes.statusCode, 200);
      assert.equal(statusRes.text().includes("SEGREDO-NUNCA-EXPOR"), false);
      const statusPayload = statusRes.json();
      assert.equal(statusPayload.configured, true);
      assert.equal(statusPayload.unidadeGestora, "160492");
      assert.equal(statusPayload.observacaoFilter, "CMSP");
      assert.equal(Object.hasOwn(statusPayload, "apiKey"), false);

      // Intervalo inválido -> 400
      const invalidRange = await postJson("/api/integrations/portal-transparencia/sync", adminToken, {
        dataInicio: "2026-04-12",
        dataFim: "2026-04-10"
      });
      assert.equal(invalidRange.statusCode, 400);

      // Almoxarifado executa sync com sucesso -> 200
      globalThis.fetch = async (url) => {
        const page = Number(new URL(url).searchParams.get("pagina"));
        if (page === 1) {
          return jsonResponse([
            {
              documento: "160492000012026NE000301",
              documentoResumido: "2026NE000301",
              especie: "Original",
              data: "10/04/2026",
              nomeFavorecido: "FORNECEDOR HTTP LTDA",
              codigoFavorecido: "55.555.555/0001-55",
              observacao: "Compra emergencial CMSP",
              valor: "420,00"
            },
            {
              documento: "160492000012026NE000302",
              documentoResumido: "2026NE000302",
              especie: "Original",
              data: "10/04/2026",
              nomeFavorecido: "FORNECEDOR IGNORADO",
              observacao: "Compra sem sigla esperada",
              valor: "100,00"
            }
          ]);
        }
        return jsonResponse([]);
      };

      const syncRes = await postJson("/api/integrations/portal-transparencia/sync", almoxToken, {
        dataInicio: "2026-04-10",
        dataFim: "2026-04-10"
      });
      assert.equal(syncRes.statusCode, 200);
      const body = syncRes.json();
      assert.equal(body.ok, true);
      assert.equal(body.importados, 1);
      assert.deepEqual(body.empenhosImportados, ["2026NE000301"]);
    } finally {
      globalThis.fetch = originalFetch;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      const latest = await readStore();
      latest.usuarios = backupUsuarios;
      latest.processos = backupProcessos;
      latest.auditoria = backupAuditoria;
      await writeStore(latest);
    }
  });
});

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload
  };
}

function postJson(path, token, body) {
  return invokeRequest({
    method: "POST",
    path,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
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
