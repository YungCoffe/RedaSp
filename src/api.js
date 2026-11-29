'use strict';

const crypto = require('node:crypto');

const {
  SalaClient, AuthenticationError, AccessError, ProtocolError, UpstreamError,
  DraftUnavailable, WriteOutcomeUnknown, SalaError,
} = require('./sala');

const chaves = require('./subscriptionKey');
const gemini = require('./gemini');

const TTL_CLIENTE = 10 * 60 * 1000;
const MAX_CLIENTES = 50;
const MAX_CORPO = 200_000;
const TIMEOUT = 90_000;

const cache = new Map();
const TOKEN = () => (process.env.API_TOKEN || '').trim();

function json(res, status, dados) {
  const corpo = JSON.stringify(dados);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(corpo),
  });
  res.end(corpo);
}

function html(res, corpo) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(corpo);
}

function autorizado(req, url) {
  const esperado = TOKEN();
  if (!esperado) return true;
  const enviado = req.headers['x-api-token'] || url.searchParams.get('token') || '';
  if (enviado.length !== esperado.length) return false;
  return crypto.timingSafeEqual(Buffer.from(enviado), Buffer.from(esperado));
}

function montarUsuario(bruto) {
  const limpo = String(bruto || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  const casada = /^(\d{6,12})([0-9A-Z])([A-Z]{2})$/.exec(limpo);
  if (!casada) return null;
  return casada[1].replace(/^0+/, '') + casada[2] + casada[3];
}

function chaveDe(user, senha) {
  const resumo = crypto.createHash('sha256').update(senha).digest('hex').slice(0, 32);
  return `${user}|${resumo}`;
}

async function clientePara(user, senha) {
  if (!user || !senha) throw new AuthenticationError('Informe user e senha.');
  const chave = chaveDe(user, senha);

  const guardado = cache.get(chave);
  if (guardado && Date.now() - guardado.visto < TTL_CLIENTE) {
    guardado.visto = Date.now();
    return { chave, cliente: guardado.cliente };
  }
  if (guardado) {
    cache.delete(chave);
    await guardado.cliente.close().catch(() => {});
  }

  const cliente = new SalaClient(chaves);
  await cliente.login(user, senha);
  cache.set(chave, { cliente, visto: Date.now() });

  if (cache.size > MAX_CLIENTES) {
    const ordenado = [...cache.entries()].sort((a, b) => a[1].visto - b[1].visto);
    for (const [antiga, item] of ordenado.slice(0, cache.size - MAX_CLIENTES)) {
      cache.delete(antiga);
      item.cliente.close().catch(() => {});
    }
  }
  return { chave, cliente };
}

function credenciais(url, req, corpo) {
  let user = url.searchParams.get('user') || '';
  let senha = url.searchParams.get('senha') || '';

  const auth = req.headers.authorization || '';
  if ((!user || !senha) && /^basic /i.test(auth)) {
    const par = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const corte = par.indexOf(':');
    if (corte > 0) {
      user = user || par.slice(0, corte);
      senha = senha || par.slice(corte + 1);
    }
  }
  if ((!user || !senha) && corpo && typeof corpo === 'object') {
    user = user || String(corpo.user || '');
    senha = senha || String(corpo.senha || '');
  }
  const montado = montarUsuario(user);
  return { user: montado || user.trim(), senha };
}

function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    const partes = [];
    let total = 0;
    req.on('data', (parte) => {
      total += parte.length;
      if (total > MAX_CORPO) {
        reject(new Error('Corpo grande demais.'));
        req.destroy();
        return;
      }
      partes.push(parte);
    });
    req.on('end', () => {
      if (!partes.length) return resolve({});
      try {
        const dados = JSON.parse(Buffer.concat(partes).toString('utf8'));
        return resolve(dados && typeof dados === 'object' ? dados : {});
      } catch {
        return reject(new Error('JSON inválido.'));
      }
    });
    req.on('error', reject);
  });
}

async function comPrazo(promessa) {
  let timer;
  try {
    return await Promise.race([
      promessa,
      new Promise((_, rejeitar) => {
        timer = setTimeout(() => rejeitar(new UpstreamError('Tempo esgotado.')), TIMEOUT);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function statusDe(erro) {
  if (erro instanceof AuthenticationError) return 401;
  if (erro instanceof AccessError) return 403;
  if (erro instanceof DraftUnavailable) return 409;
  if (erro instanceof WriteOutcomeUnknown) return 502;
  if (erro instanceof UpstreamError) return 504;
  if (erro instanceof ProtocolError) return 502;
  if (erro instanceof SalaError) return 502;
  if (erro instanceof gemini.GeminiError) return 502;
  if (erro instanceof RangeError) return 400;
  return 500;
}

/* ---------- rotas ---------- */

async function rotaListar(req, res, url) {
  const { user, senha } = credenciais(url, req);
  const { cliente } = await clientePara(user, senha);
  const lista = await comPrazo(cliente.listEssays());

  json(res, 200, {
    total: lista.data.length,
    completa: lista.completa,
    redacoes: lista.data.map((t) => ({
      id: t.id, titulo: t.title, prazo: t.dueDate,
      status: t.status, temRascunho: Boolean(t.answerId),
    })),
  });
}

async function rotaDetalhe(req, res, url, id) {
  const { user, senha } = credenciais(url, req);
  const { cliente } = await clientePara(user, senha);
  const detalhe = await comPrazo(cliente.getDetail(id));

  json(res, 200, {
    id: detalhe.id,
    titulo: detalhe.title,
    tema: detalhe.statement || detalhe.description,
    minChars: detalhe.minChars,
    maxChars: detalhe.maxChars,
    temRascunho: Boolean(detalhe.draft),
    caracteresAtuais: detalhe.draft?.body ? detalhe.draft.body.length : 0,
  });
}

async function rotaGerar(req, res, url, id, corpo) {
  const { user, senha } = credenciais(url, req, corpo);
  const { cliente } = await clientePara(user, senha);
  const detalhe = await comPrazo(cliente.getDetail(id));
  const tema = (detalhe.statement || detalhe.description || detalhe.title || '').trim();
  if (!tema) throw new ProtocolError('Tema não disponível.');

  const resultado = await comPrazo(
    gemini.generate(tema, detalhe.minChars, detalhe.maxChars, String(corpo.instrucoes || '')),
  );

  json(res, 200, {
    id,
    titulo: resultado.titulo,
    texto: resultado.texto,
    caracteres: resultado.texto.length,
    minimo: resultado.minimo,
    maximo: resultado.maximo,
    limitesInformados: resultado.limitesInformados,
    modelo: resultado.modelo,
    dentroDaFaixa: resultado.dentro,
    tentativas: resultado.tentativas,
  });
}

async function rotaSalvar(req, res, url, id, corpo) {
  const { user, senha } = credenciais(url, req, corpo);
  const titulo = String(corpo.titulo || '').trim();
  const texto = String(corpo.texto || '').trim();
  if (!titulo || !texto) throw new RangeError('Informe titulo e texto.');

  const { cliente } = await clientePara(user, senha);
  const resultado = await comPrazo(cliente.saveDraft(id, titulo, texto));

  json(res, 200, {
    ok: true,
    redacaoId: resultado.redacaoId,
    rascunhoId: resultado.rascunhoId,
    metodo: resultado.metodo,
    status: resultado.status,
    avisos: resultado.avisos,
  });
}

/* ---------- página ---------- */

const PAGINA = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Redações</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;padding:20px;font:15px/1.5 system-ui,sans-serif;background:#12131a;color:#e6e7ee;max-width:860px}
h1{font-size:19px;margin:0 0 16px}
h2{font-size:16px;margin:24px 0 8px}
label{display:block;font-size:12px;color:#9aa0b5;margin:10px 0 4px}
input,textarea,button{font:inherit;border-radius:8px;border:1px solid #2c2f3d;background:#1a1c26;color:#e6e7ee;padding:9px 11px;width:100%}
textarea{min-height:220px;resize:vertical;font-family:ui-monospace,monospace;font-size:13px}
button{cursor:pointer;background:#3b4cca;border-color:#3b4cca;font-weight:600;width:auto;padding:9px 16px}
button.sec{background:#232634;border-color:#2c2f3d;font-weight:500}
button:disabled{opacity:.5;cursor:default}
.linha{display:flex;gap:10px;flex-wrap:wrap;align-items:end}
.linha>div{flex:1;min-width:140px}
.aviso{padding:10px 12px;border-radius:8px;background:#3a1f22;border:1px solid #5c2b30;margin:12px 0;white-space:pre-wrap}
.aviso.ok{background:#1c3325;border-color:#2a4d36}
ul{list-style:none;padding:0;margin:0}
li{padding:11px 13px;border:1px solid #2c2f3d;border-radius:8px;margin-bottom:8px;cursor:pointer;background:#1a1c26}
li:hover{border-color:#3b4cca}
li small{display:block;color:#8a90a6;font-size:12px;margin-top:3px}
.meta{color:#8a90a6;font-size:13px;margin:6px 0}
.oculto{display:none}
</style>
</head>
<body>
<h1>Redações — Sala do Futuro</h1>

<div class="linha">
  <div><label>RA + dígito + UF</label><input id="acesso" placeholder="123456789XSP"></div>
  <div><label>Senha</label><input id="senha" type="password"></div>
  <div><button id="entrar">Entrar</button></div>
</div>

<div id="mensagem"></div>

<section id="listaSecao" class="oculto">
  <h2>Pendentes</h2>
  <ul id="lista"></ul>
</section>

<section id="detalheSecao" class="oculto">
  <h2 id="detalheTitulo">Redação</h2>
  <p class="meta" id="detalheMeta"></p>
  <p id="detalheTema" style="white-space:pre-wrap"></p>
  <div class="linha">
    <div><label>Instruções (opcional)</label><input id="instrucoes"></div>
    <div><button id="gerar">Gerar com IA</button></div>
    <div><button class="sec" id="voltar">Voltar</button></div>
  </div>
  <label>Título</label><input id="titulo">
  <label>Texto</label><textarea id="texto"></textarea>
  <p class="meta" id="contagem"></p>
  <button id="salvar">Salvar como rascunho</button>
</section>

<script>
const estado = { cred: null, atual: null };
const token = new URLSearchParams(location.search).get('token') || '';
const $ = (id) => document.getElementById(id);

function montarUsuario(bruto) {
  const limpo = String(bruto || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  const casada = /^(\\d{6,12})([0-9A-Z])([A-Z]{2})$/.exec(limpo);
  if (!casada) return null;
  return casada[1].replace(/^0+/, '') + casada[2] + casada[3];
}

function parametros(extra) {
  const p = new URLSearchParams({ user: estado.cred.user, senha: estado.cred.senha });
  if (token) p.set('token', token);
  for (const [k, v] of Object.entries(extra || {})) p.set(k, v);
  return p.toString();
}

function avisar(texto, ok) {
  const alvo = $('mensagem');
  alvo.className = texto ? (ok ? 'aviso ok' : 'aviso') : '';
  alvo.textContent = texto || '';
}

function ocupado(sim) {
  for (const b of document.querySelectorAll('button')) b.disabled = sim;
}

async function chamar(caminho, opcoes) {
  const res = await fetch(caminho, opcoes);
  let dados = {};
  try { dados = await res.json(); } catch {}
  if (!res.ok) throw new Error(dados.erro || ('HTTP ' + res.status));
  return dados;
}

function atualizarContagem() {
  const n = $('texto').value.length;
  $('contagem').textContent = n ? n + ' caracteres' : '';
}

$('texto').addEventListener('input', atualizarContagem);

$('entrar').onclick = async () => {
  const usuario = montarUsuario($('acesso').value);
  if (!usuario) return avisar('Informe RA, dígito e UF juntos, como 123456789XSP.');
  if (!$('senha').value) return avisar('Informe a senha.');
  estado.cred = { user: usuario, senha: $('senha').value };
  ocupado(true);
  avisar('Entrando...', true);
  try {
    const dados = await chamar('/api/redacoes?' + parametros());
    avisar('');
    desenharLista(dados);
  } catch (e) {
    estado.cred = null;
    avisar('Falha: ' + e.message);
  } finally { ocupado(false); }
};

function desenharLista(dados) {
  const lista = $('lista');
  lista.innerHTML = '';
  if (!dados.redacoes.length) {
    $('listaSecao').classList.remove('oculto');
    lista.innerHTML = '<li>Nenhuma pendente. A lista pode ser incompleta.</li>';
    return;
  }
  for (const r of dados.redacoes) {
    const item = document.createElement('li');
    const forte = document.createElement('strong');
    forte.textContent = r.titulo || '(sem título)';
    const pequeno = document.createElement('small');
    pequeno.textContent = (r.prazo || 'sem prazo') + (r.temRascunho ? ' • rascunho' : '');
    item.append(forte, pequeno);
    item.onclick = () => abrir(r.id);
    lista.appendChild(item);
  }
  $('listaSecao').classList.remove('oculto');
  $('detalheSecao').classList.add('oculto');
}

async function abrir(id) {
  ocupado(true);
  avisar('');
  try {
    const d = await chamar('/api/redacao/' + id + '?' + parametros());
    estado.atual = d;
    $('detalheTitulo').textContent = d.titulo || 'Redação ' + id;
    const faixa = d.minChars || d.maxChars
      ? 'Limite: ' + (d.minChars ? 'mín ' + d.minChars + ' ' : '') + (d.maxChars ? 'máx ' + d.maxChars : '')
      : 'Limite não informado';
    $('detalheMeta').textContent = faixa + (d.temRascunho ? ' • já existe rascunho com ' + d.caracteresAtuais + ' caracteres' : '');
    $('detalheTema').textContent = d.tema || '(sem tema)';
    $('texto').value = '';
    $('titulo').value = '';
    atualizarContagem();
    $('listaSecao').classList.add('oculto');
    $('detalheSecao').classList.remove('oculto');
  } catch (e) {
    avisar('Falha: ' + e.message);
  } finally { ocupado(false); }
}

$('voltar').onclick = () => {
  $('detalheSecao').classList.add('oculto');
  $('listaSecao').classList.remove('oculto');
};

$('gerar').onclick = async () => {
  ocupado(true);
  avisar('Gerando, pode levar até um minuto...', true);
  try {
    const d = await chamar('/api/redacao/' + estado.atual.id + '/gerar?' + parametros(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instrucoes: $('instrucoes').value }),
    });
    $('titulo').value = d.titulo;
    $('texto').value = d.texto;
    atualizarContagem();
    avisar((d.dentroDaFaixa ? 'Pronto' : 'Pronto, mas fora da faixa') +
      '. Modelo ' + d.modelo + ', ' + d.caracteres + ' caracteres. Confira antes de salvar.', true);
  } catch (e) {
    avisar('Falha: ' + e.message);
  } finally { ocupado(false); }
};

$('salvar').onclick = async () => {
  ocupado(true);
  avisar('Salvando...', true);
  try {
    const d = await chamar('/api/redacao/' + estado.atual.id + '/rascunho?' + parametros(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ titulo: $('titulo').value, texto: $('texto').value }),
    });
    avisar('Rascunho salvo (' + d.metodo + ', id + (d.rascunhoId || '?') + '). Não é entrega final.' +
      (d.avisos.length ? ' ' + d.avisos.join(' ') : ''), true);
  } catch (e) {
    avisar('Falha: ' + e.message);
  } finally { ocupado(false); }
};
</script>
</body>
</html>`;

/* ---------- roteador ---------- */

async function tratar(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const rota = url.pathname;

  try {
    if (req.method === 'GET' && (rota === '/' || rota === '/index.html')) return html(res, PAGINA);
    if (req.method === 'GET' && rota === '/health') return json(res, 200, { ok: true });

    if (!rota.startsWith('/api/')) return json(res, 404, { erro: 'Rota desconhecida.' });
    if (!autorizado(req, url)) return json(res, 401, { erro: 'Token de acesso inválido.' });

    if (req.method === 'GET' && rota === '/api/redacoes') return await rotaListar(req, res, url);

    const casada = /^\/api\/redacao\/([A-Za-z0-9_-]{1,100})(?:\/(gerar|rascunho))?$/.exec(rota);
    if (casada) {
      const [, id, acao] = casada;
      if (!acao && req.method === 'GET') return await rotaDetalhe(req, res, url, id);
      if (acao && req.method === 'POST') {
        const corpo = await lerCorpo(req);
        if (acao === 'gerar') return await rotaGerar(req, res, url, id, corpo);
        return await rotaSalvar(req, res, url, id, corpo);
      }
    }

    return json(res, 404, { erro: 'Rota desconhecida.' });
  } catch (falha) {
    const status = statusDe(falha);
    const mensagem = falha instanceof SalaError || falha instanceof gemini.GeminiError || falha instanceof RangeError
      ? falha.message
      : 'Falha inesperada.';
    if (status >= 500) console.error(`[api] ${req.method} ${rota} -> ${status}:`, falha?.message || falha);
    return json(res, status, { erro: mensagem, incerto: falha instanceof WriteOutcomeUnknown });
  }
}

const limpeza = setInterval(() => {
  const agora = Date.now();
  for (const [chave, item] of cache) {
    if (agora - item.visto > TTL_CLIENTE) {
      cache.delete(chave);
      item.cliente.close().catch(() => {});
    }
  }
}, 60_000);
limpeza.unref();

async function fechar() {
  clearInterval(limpeza);
  const itens = [...cache.values()];
  cache.clear();
  await Promise.allSettled(itens.map((i) => i.cliente.close()));
}

module.exports = { tratar, fechar };
