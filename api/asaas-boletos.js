// Lima Gestão Financeira — ponte segura com o Asaas (função do Vercel)
//
// Variáveis de ambiente (Vercel → Settings → Environment Variables):
//   ASAAS_API_KEY          = chave da conta REAL do Asaas (produção) — NUNCA no código
//   ASAAS_SANDBOX_API_KEY  = chave da conta de TESTES (sandbox.asaas.com)
//   ASAAS_AMBIENTE         = sandbox (testes) ou producao (cobrança real). Padrão: sandbox
//   ALLOWED_EMAIL   = e-mail de login do sistema que pode emitir boletos
//   FIREBASE_API_KEY (opcional) = apiKey do Firebase; se vazio usa a do app
//
// Só aceita chamadas de quem está logado no sistema (token do Firebase).

const FB_KEY_PADRAO = 'AIzaSyBhtmFGyPIZD0gx2_67qRHokqFhdBVbP8E';
const dig = s => String(s || '').replace(/\D/g, '');

function ambiente() {
  return String(process.env.ASAAS_AMBIENTE || 'sandbox').toLowerCase().startsWith('prod') ? 'producao' : 'sandbox';
}
function base() {
  return ambiente() === 'producao' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
}
function chave() {
  return ambiente() === 'producao' ? process.env.ASAAS_API_KEY : (process.env.ASAAS_SANDBOX_API_KEY || '');
}
function erro(msg, status) { const e = new Error(msg); e.status = status; return e; }

async function asaas(path, opt = {}) {
  const r = await fetch(base() + path, {
    method: opt.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      'access_token': chave(),
      'User-Agent': 'LimaGestaoFinanceira/1.0'
    },
    body: opt.body ? JSON.stringify(opt.body) : undefined
  });
  const txt = await r.text();
  let j = {};
  try { j = txt ? JSON.parse(txt) : {}; } catch (e) { j = { raw: txt }; }
  if (!r.ok) {
    const msg = (j.errors && j.errors.map(x => x.description).join(' | ')) || ('Asaas respondeu HTTP ' + r.status);
    throw erro(msg, r.status === 401 ? 502 : r.status);
  }
  return j;
}

async function verificaUsuario(req) {
  const h = req.headers.authorization || '';
  const tk = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!tk) throw erro('Não autenticado.', 401);
  const key = process.env.FIREBASE_API_KEY || FB_KEY_PADRAO;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: tk })
  });
  const j = await r.json().catch(() => ({}));
  const u = j.users && j.users[0];
  if (!r.ok || !u) throw erro('Sessão expirada. Saia e entre de novo no sistema.', 401);
  const permitidos = String(process.env.ALLOWED_EMAIL || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (permitidos.length && !permitidos.includes(String(u.email || '').toLowerCase())) throw erro('Este usuário não tem permissão para emitir boletos.', 403);
  return u;
}

// Endereço do cliente no formato do Asaas (só vai se tiver CEP com 8 números)
function enderecoAsaas(c) {
  const cep = dig(c.cep);
  if (cep.length !== 8) return null;
  const e = { postalCode: cep, addressNumber: String(c.nro || '').trim() || 'S/N' };
  if (c.logr) e.address = String(c.logr).trim();
  if (c.compl) e.complement = String(c.compl).trim();
  if (c.bairro) e.province = String(c.bairro).trim();
  return e;
}

// Atualiza um cliente que já existe no Asaas com o endereço do sistema.
// Se vier a configuração de avisos (av), também acerta o celular e os avisos automáticos.
async function sincronizaCliente(id, c, exigeEndereco, _legado, av) {
  const end = enderecoAsaas(c);
  const corpo = Object.assign({}, end || {});
  const fone = dig(c.whats).replace(/^55(?=\d{10,11}$)/, '');
  if (av && fone.length >= 10) corpo.mobilePhone = fone;
  if (Object.keys(corpo).length) {
    try {
      await asaas('/customers/' + id, { method: 'POST', body: corpo });
    } catch (e) {
      if (exigeEndereco && end) throw erro('O Asaas não aceitou o endereço do cliente (' + e.message + '). Confira o CEP e o número no cadastro do cliente.', 400);
    }
  }
  if (av) await configuraAvisos(id, av);
}

// Avisos automáticos do Asaas — SÓ pelo WhatsApp. E-mail, SMS e ligação ficam sempre desligados para o cliente.
// av = { whats: aviso de atraso, repetir: 1|7|15|30 dias,
//        novo: envia o boleto assim que for gerado, venc: lembrete no dia do vencimento }
function algumAviso(av) { return !!(av && (av.whats || av.novo || av.venc)); }
async function configuraAvisos(id, av) {
  const liga = algumAviso(av);
  const rep = [1, 7, 15, 30].includes(+av.repetir) ? +av.repetir : 7;
  if (liga) {
    const lst = await asaas('/customers/' + id + '/notifications?limit=100');
    const data = lst.data || [];
    // lembrete do vencimento: usa o aviso de offset 0; se não houver, adapta o primeiro de vencimento
    const dues = data.filter(n => n.event === 'PAYMENT_DUEDATE_WARNING');
    const dueAlvo = dues.find(n => !n.scheduleOffset) || dues[0];
    const itens = data.map(n => {
      const atraso = n.event === 'PAYMENT_OVERDUE' && !!av.whats;
      const novo = n.event === 'PAYMENT_CREATED' && !!av.novo;
      const venc = !!av.venc && dueAlvo && n.id === dueAlvo.id;
      const zap = atraso || novo || venc;
      const o = {
        id: n.id,
        enabled: zap || !!n.emailEnabledForProvider, // e-mail para você (titular) continua como estava
        emailEnabledForProvider: !!n.emailEnabledForProvider,
        smsEnabledForProvider: false,
        emailEnabledForCustomer: false,
        smsEnabledForCustomer: false,
        phoneCallEnabledForCustomer: false,
        whatsappEnabledForCustomer: zap
      };
      if (atraso && n.scheduleOffset) o.scheduleOffset = rep; // o aviso de atraso que se repete
      if (venc && n.scheduleOffset) o.scheduleOffset = 0;      // no próprio dia do vencimento
      return o;
    });
    if (itens.length) {
      try {
        await asaas('/notifications/batch', { method: 'PUT', body: { customer: id, notifications: itens } });
      } catch (e) { // se o Asaas recusar algum intervalo, grava sem mudar os intervalos
        await asaas('/notifications/batch', { method: 'PUT', body: { customer: id, notifications: itens.map(({ scheduleOffset, ...r }) => r) } });
      }
    }
  }
  await asaas('/customers/' + id, { method: 'POST', body: { notificationDisabled: !liga } });
}

// Procura o cliente no Asaas pelo CPF/CNPJ; se não existir, cadastra.
// Cliente novo nasce com os avisos do Asaas DESLIGADOS; se vier "av", liga só o WhatsApp de atraso.
// Leva junto o endereço cadastrado no sistema (exigido na nota fiscal).
async function clienteAsaas(c, exigeEndereco, av) {
  const doc = dig(c.doc);
  if (doc.length !== 11 && doc.length !== 14) throw erro('Cliente sem CPF/CNPJ válido: ' + (c.nome || ''), 400);
  const busca = await asaas('/customers?cpfCnpj=' + doc + '&limit=1');
  if (busca.data && busca.data.length) {
    const ex = busca.data[0];
    await sincronizaCliente(ex.id, c, exigeEndereco, null, av);
    return ex.id;
  }
  const fone = dig(c.whats).replace(/^55(?=\d{10,11}$)/, '');
  const end = enderecoAsaas(c);
  const corpo = Object.assign({ name: c.nome, cpfCnpj: doc, notificationDisabled: true, externalReference: c.id || undefined }, end || {});
  if (/\S+@\S+\.\S+/.test(c.email || '')) corpo.email = c.email.trim();
  if (fone.length >= 10) corpo.mobilePhone = fone;
  let id;
  try {
    id = (await asaas('/customers', { method: 'POST', body: corpo })).id;
  } catch (e) {
    if (exigeEndereco && end) throw erro('O Asaas não aceitou o cadastro do cliente (' + e.message + '). Confira o CEP e o número no cadastro do cliente.', 400);
    // se o e-mail/telefone/endereço estiver num formato que o Asaas não aceita, cadastra só com nome e documento
    id = (await asaas('/customers', { method: 'POST', body: { name: c.nome, cpfCnpj: doc, notificationDisabled: true } })).id;
  }
  if (algumAviso(av)) await configuraAvisos(id, av);
  return id;
}

async function beneficiario() {
  try {
    const i = await asaas('/myAccount/commercialInfo');
    return { nome: i.companyName || i.name || '', doc: i.cpfCnpj || '' };
  } catch (e) { return null; }
}

async function dadosBoleto(id) {
  const [p, lin, pix, ben] = await Promise.all([
    asaas('/payments/' + id),
    asaas('/payments/' + id + '/identificationField').catch(() => null),
    asaas('/payments/' + id + '/pixQrCode').catch(() => null),
    beneficiario()
  ]);
  return {
    id: p.id, status: p.status, valor: p.value, liquido: p.netValue, venc: p.dueDate,
    linha: (lin && lin.identificationField) || '', barras: (lin && lin.barCode) || '',
    nossoNumero: (lin && lin.nossoNumero) || p.nossoNumero || '',
    pixPayload: (pix && pix.payload) || '', pixImg: (pix && pix.encodedImage) || '',
    url: p.bankSlipUrl || '', fatura: p.invoiceUrl || '', benef: ben
  };
}

function resumoNF(i) {
  return { id: i.id, status: i.status, numero: i.number || '', pdf: i.pdfUrl || '', xml: i.xmlUrl || '',
    motivo: i.statusDescription || '', valor: i.value, data: i.effectiveDate || '' };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Use POST' });
  try {
    if (!chave()) return res.status(500).json({ erro: ambiente() === 'producao' ? 'A chave do Asaas (ASAAS_API_KEY) não está cadastrada no Vercel.' : 'A chave de testes (ASAAS_SANDBOX_API_KEY) ainda não foi cadastrada no Vercel.' });
    await verificaUsuario(req);
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const amb = ambiente();

    switch (b.acao) {
      case 'testar': {
        const s = await asaas('/finance/balance');
        const ben = await beneficiario();
        return res.json({ ok: true, ambiente: amb, saldo: s.balance, benef: ben });
      }
      case 'criar': {
        const customer = await clienteAsaas(b.cliente || {}, false, b.avisos || null);
        const valor = Math.round(Number(b.valor) * 100) / 100;
        if (!(valor >= 5)) throw erro('O Asaas só emite boleto a partir de R$ 5,00.', 400);
        const corpo = {
          customer, billingType: 'BOLETO', value: valor, dueDate: b.venc,
          description: String(b.desc || '').slice(0, 500), externalReference: b.ref || undefined
        };
        const multa = Number(b.multa) || 0, juros = Number(b.juros) || 0;
        if (multa > 0) corpo.fine = { value: multa, type: 'PERCENTAGE' };
        if (juros > 0) corpo.interest = { value: juros };
        const p = await asaas('/payments', { method: 'POST', body: corpo });
        return res.json({ ambiente: amb, ...(await dadosBoleto(p.id)) });
      }
      case 'avisosCliente': { // aplica a configuração de avisos a um cliente que já está no Asaas
        const c = b.cliente || {}, doc = dig(c.doc);
        if (doc.length !== 11 && doc.length !== 14) return res.json({ ok: false, motivo: 'sem CPF/CNPJ' });
        const busca = await asaas('/customers?cpfCnpj=' + doc + '&limit=1');
        if (!busca.data || !busca.data.length) return res.json({ ok: false, motivo: 'ainda não está no Asaas' });
        const ex = busca.data[0];
        await sincronizaCliente(ex.id, c, false, null, b.avisos || { whats: false });
        const temCel = dig(c.whats).length >= 10 || !!ex.mobilePhone;
        return res.json({ ok: true, celular: temCel });
      }
      case 'dados':
        return res.json({ ambiente: amb, ...(await dadosBoleto(b.id)) });
      case 'status': {
        const ids = (b.ids || []).slice(0, 150), out = [];
        for (let i = 0; i < ids.length; i += 5) {
          out.push(...await Promise.all(ids.slice(i, i + 5).map(id => asaas('/payments/' + id)
            .then(p => ({ id, status: p.status, valor: p.value, liquido: p.netValue, forma: p.billingType,
              dataPag: p.clientPaymentDate || p.paymentDate || p.confirmedDate || null }))
            .catch(e => ({ id, erro: e.message })))));
        }
        return res.json({ ambiente: amb, itens: out });
      }
      case 'pdf': { // PDF original do boleto no Asaas (reserva do botão Compartilhar)
        const p = await asaas('/payments/' + b.id);
        if (!p.bankSlipUrl) throw erro('Este boleto não tem PDF no Asaas.', 404);
        const r = await fetch(p.bankSlipUrl, { headers: { 'User-Agent': 'LimaGestaoFinanceira/1.0' }, redirect: 'follow' });
        const buf = Buffer.from(await r.arrayBuffer());
        if (!r.ok || buf.slice(0, 4).toString() !== '%PDF') throw erro('O Asaas não devolveu o PDF do boleto.', 502);
        return res.json({ pdf: buf.toString('base64') });
      }
      case 'cancelar':
        await asaas('/payments/' + b.id, { method: 'DELETE' });
        return res.json({ ok: true });

      // ===== NOTA FISCAL DE SERVIÇO (NFS-e) =====
      case 'nfServicos': {
        try {
          const todos = [], vistos = new Set();
          for (let off = 0, pag = 0; pag < 40; pag++, off += 100) {
            const r = await asaas('/invoices/municipalServices?limit=100&offset=' + off + (b.busca ? '&description=' + encodeURIComponent(b.busca) : ''));
            const d = r.data || [];
            let novos = 0;
            for (const x of d) { if (vistos.has(x.id)) continue; vistos.add(x.id); novos++; todos.push({ id: x.id, nome: x.description, iss: x.issTax }); }
            if (d.length < 100 || !novos) break; // última página (o Asaas nem sempre informa hasMore)
          }
          return res.json({ itens: todos });
        } catch (e) {
          return res.json({ itens: [], aviso: e.message });
        }
      }
      case 'nfEmitir': {
        const n = b.nota || {};
        const valor = Math.round(Number(n.valor) * 100) / 100;
        if (!(valor > 0)) throw erro('Valor da nota inválido.', 400);
        if (!n.servicoCodigo && !n.servicoId) throw erro('Configure o código do serviço da nota em Cadastros.', 400);
        const corpo = {
          serviceDescription: String(n.descricao || '').slice(0, 2000),
          observations: String(n.observacoes || '').slice(0, 1000),
          value: valor, deductions: 0,
          effectiveDate: n.data,
          externalReference: n.ref || undefined,
          municipalServiceName: n.servicoNome || undefined,
          taxes: {
            retainIss: !!n.retemIss,
            iss: Number(n.iss) || 0, cofins: Number(n.cofins) || 0, csll: Number(n.csll) || 0,
            inss: Number(n.inss) || 0, ir: Number(n.ir) || 0, pis: Number(n.pis) || 0
          }
        };
        if (n.servicoId) corpo.municipalServiceId = n.servicoId;
        else { corpo.municipalServiceId = null; corpo.municipalServiceCode = n.servicoCodigo; }
        if (n.paymentId) {
          corpo.payment = n.paymentId;
          // a nota usa o cliente da cobrança: atualiza o endereço dele antes de emitir
          const pg = await asaas('/payments/' + n.paymentId);
          if (pg.customer) await sincronizaCliente(pg.customer, b.cliente || {}, true);
        } else corpo.customer = await clienteAsaas(b.cliente || {}, true);
        const inv = await asaas('/invoices', { method: 'POST', body: corpo });
        let fim = inv;
        try { fim = await asaas('/invoices/' + inv.id + '/authorize', { method: 'POST' }); } catch (e) { /* fica agendada para a data informada */ }
        return res.json(resumoNF(fim));
      }
      case 'nfStatus': {
        const ids = (b.ids || []).slice(0, 100), out = [];
        for (let i = 0; i < ids.length; i += 5) {
          out.push(...await Promise.all(ids.slice(i, i + 5).map(id => asaas('/invoices/' + id).then(resumoNF).catch(e => ({ id, erro: e.message })))));
        }
        return res.json({ itens: out });
      }
      case 'nfCancelar': {
        const r = await asaas('/invoices/' + b.id + '/cancel', { method: 'POST' });
        return res.json(resumoNF(r));
      }
      default:
        return res.status(400).json({ erro: 'Ação desconhecida.' });
    }
  } catch (e) {
    const st = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
    return res.status(st).json({ erro: e.message });
  }
};
