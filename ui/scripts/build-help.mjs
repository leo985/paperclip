import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import React from 'react';
import { createHash } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { extensionGuideBody, extensionGuideHeadingId, extensionGuideId, extensionGuideImagePrefix } from '../src/content/extension-guide.mjs';
const help = JSON.parse(await readFile(new URL('../src/content/dsp7-help.json', import.meta.url), 'utf8'));
const guideFile = new URL('../../doc/plugins/PLATFORM_EXTENSION_GUIDE.zh-CN.md', import.meta.url);
const guideBody = extensionGuideBody(await readFile(guideFile, 'utf8'));
const guideImages = new Map(await Promise.all(
  (await readdir(new URL(extensionGuideImagePrefix, guideFile))).filter(name => name.endsWith('.png')).map(async name => {
    const path = extensionGuideImagePrefix + name;
    return [path, `data:image/png;base64,${(await readFile(new URL(path, guideFile))).toString('base64')}`];
  }),
));

function guideHeadings() {
  return tree => {
    for (const heading of tree.children.filter(node => node.type === 'heading')) {
      const title = heading.children.map(node => node.value ?? '').join('');
      heading.data = { hProperties: { id: extensionGuideHeadingId(title) } };
    }
  };
}

function renderBody(section) {
  const isGuide = section.id === extensionGuideId;
  return renderToStaticMarkup(React.createElement(Markdown, {
    remarkPlugins: isGuide ? [remarkGfm, guideHeadings] : [remarkGfm],
    children: isGuide ? guideBody : section.body,
    components: isGuide ? {
      img: ({ node, src, ...props }) => React.createElement('img', {
        ...props, src: guideImages.get(src) ?? src, loading: 'lazy', style: { maxWidth: '100%', height: 'auto' },
      }),
    } : undefined,
  }));
}
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const sections = help.sections.map(section => `<article id="${escape(section.id)}"><p class="category">${escape(section.category)}</p><h2>${escape(section.title)}</h2><p>${escape(section.summary)}</p><aside><strong>什么时候使用</strong><ul>${section.scenarios.map(s => `<li>${escape(s)}</li>`).join('')}</ul></aside>${section.id === "workflow" ? `<figure class="workflow"><a href="/zhiyan-workflow.svg" target="_blank" rel="noreferrer">打开完整流程图 / 放大查看</a><button type="button" class="diagram-zoom" aria-pressed="false">放大阅读</button><div class="workflow-scroll" tabindex="0" role="region" aria-label="工作流程图，可横向滚动"><img src="/zhiyan-workflow.svg" width="1200" height="1180" alt="人员与 Jira、智研协同平台、研发电脑、Harness Tracker 四条泳道，从指派、执行、阻塞决策到交付验收。详细步骤见下方文字。"></div><figcaption>从上往下阅读；橙色表示人工决策分支，虚线表示无需决策时继续。默认适应页面宽度；点击“放大阅读”后可左右滚动。</figcaption></figure>` : ""}${renderBody(section)}<a href="#top">返回目录 ↑</a></article>`).join('\n');
const categories = [...new Set(help.sections.map(s => s.category))];
const directory = categories.map((category, index) => `<details data-category="${escape(category)}"${index === 0 ? ' open' : ''}><summary>${escape(category)}<span>${help.sections.filter(s => s.category === category).length}</span></summary><div>${help.sections.filter(s => s.category === category).map(s => `<a href="#${escape(s.id)}" data-topic="${escape(s.id)}">${escape(s.title)}</a>`).join('')}</div></details>`).join('');
const css = await readFile(new URL('help-manual.css', import.meta.url), 'utf8');
const js = await readFile(new URL('help-manual.js', import.meta.url), 'utf8');
const version = createHash('sha256').update(css + js).digest('hex').slice(0, 12);
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(help.title)}</title><link rel="stylesheet" href="/help.css?v=${version}"></head><body><header id="top"><h1>${escape(help.title)}</h1><p>功能说明 · 使用场景 · 操作流程 · 故障排查</p><p>更新于 ${escape(help.updated)} · 当前 DSP7 接入版本</p><div class="actions"><a href="/">进入网站</a><button id="print" type="button">打印 / 保存 PDF</button></div></header><div class="reader"><div class="toolbar"><button id="toggle-directory" aria-expanded="true" aria-controls="directory-slot" type="button">收起目录</button><button id="open-directory" type="button" aria-haspopup="dialog">浏览主题</button><label class="sr-only" for="search">搜索完整手册</label><input type="search" id="search" placeholder="搜索席位、审批、Token…"><span id="count" aria-live="polite">${help.sections.length} 个主题</span></div><div class="layout"><div id="directory-slot"><nav id="directory" aria-label="帮助目录">${directory}</nav></div><main>${sections}<p id="empty" hidden>没有找到相关内容，请换一个关键词。</p></main></div></div><dialog id="topics-dialog" aria-labelledby="drawer-title"><div class="drawer-header"><h2 id="drawer-title">帮助主题</h2><button id="close-directory" type="button" aria-label="关闭帮助目录">关闭</button></div><label class="sr-only" for="drawer-search">搜索帮助内容</label><input id="drawer-search" type="search" placeholder="搜索帮助内容"><div id="drawer-body"></div></dialog><script src="/help.js?v=${version}" defer></script></body></html>`;
const target = new URL('../public/', import.meta.url);
await mkdir(target, {recursive:true});
await Promise.all([writeFile(new URL('help.html', target), html), writeFile(new URL('help.css', target), css), writeFile(new URL('help.js', target), js)]);
console.log(`Generated public help: ${help.sections.length} topics`);
