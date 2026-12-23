import fs from 'node:fs';
import path from 'node:path';

function escapeHTML(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');  
}

const defaultFilters = {
  upper: (v) => String(v ?? '').toUpperCase(),
  lower: (v) => String(v ?? '').toLowerCase(),
  trim: (v) => String(v ?? '').trim(),
  length: (v) => (v?.length ?? 0),
  default: (v, fallback='') => (v == null || v === '' ? fallback : v),
  json: (v) => JSON.stringify(v),
}

function compileExpression(rawExpr) {
  const parts = rawExpr.split('|').map((p) => p.trim());
  let expr = parts[0];
  let isSafe = false;

  for (let i = 1; i < parts.length; i++) {
    const filterPart = parts[i];
    if (filterPart === 'safe') {
      isSafe = true
      continue;
    }
    const match = filterPart.match(/^(\w+)(?:\((,*)\))?$/);
    if (match) {
      const [, name, args] = match;
      const safeName = JSON.stringify(name);
      expr = args
        ? `filters[${safeName}](${expr}, ${args}})`
        : `filters[${safeName}](${expr})`
    }
  }

  return isSafe
    ? `out += (${expr} ?? "");\n`
    : `out += escapeHTML(${expr});\n`;
}
  function compileBody(template, filters) {
    const tokenRegex = /\{#[\s\S]*?#\}|\{\{([\s\S]+?)\}\}|\{%([\s\S]+?)%\}/g;
    let code = 'let out = "";\nwith (scope) {\n';
    let cursor = 0;
    let match;
    
    while ((match = tokenRegex.exec(template)) !== null) {
      const htmlChunk = template.slice(cursor, match.index);
      if (htmlChunk) {
        code += `out += ${JSON.stringify(htmlChunk)};\n`;
      }

      const [fullMatch, exprContent, stmtContent] = match;

      if (exprContent !== undefined) {
        code += compileExpression(exprContent.trim())
      } else if (stmtContent !== undefined) {
        const stmt = stmtContent.trim();

        if (stmt.startsWith('if ')) {
          code += `if (${stmt.slice(3).trim()}) {\n`;
        } else if (stmt.startsWith('elif ')) {
          code += `} else if (${stmt.slice(5).trim()}) {\n`;
        } else if (stmt === 'else') {
          code += `} else {\n`;
        } else if (stmt === 'endif') {
          code += `}\n`;
        } else if (stmt.startsWith('for ')) {
            const forMatch = stmt.match(/^for\s+(\w+)\s+in\s+([\s\S]+)$/);
            if (!forMatch) throw new SyntaxError(`[Ninja] Invalid for tag: {% ${stmt} }%`);
            const [, itemVar, listExpr] = forMatch;
            const idxVar = `_i_${cursor}`;
            const listVar = `_list_${cursor}`;

            code += `const ${listVar} = (${listExpr.trim()}) || [];\n`;
            code += `for (let ${idxVar} = 0; ${idxVar} < ${listVar}.length; ${idxVar}++) {\n`;
            code += `  const ${itemVar} = ${listVar}[${idxVar}];\n`;
            code += `  const loop = { index: ${idxVar} + 1, index0: ${idxVar}, first: ${idxVar} === 0, last: ${idxVar} === ${listVar}.length - 1 };\n`; 
         } else if (stmt === 'endfor') {
           code += '}\n';
         } else if (stmt.startsWith('set ')) {
           code += `var ${stmt.slice(4).trim()};\n`;
         } else if (stmt.startsWith('include ')) {
            const incMatch = stmt.match(/^include\s+(['"`].+?['"`])(?:\s+with\s+([\s\S]+))?$/);
            if (!incMatch) throw new SyntaxError(`[Ninja] Invalid include tag: {%  ${stmt} %}`);
            const [, partialExpr, extraScopeExpr] = incMatch;

            code += extraScopeExpr
             ? `out += __ctx.include(${partialExpr}, Object.assign({}, scope, ${extraScopeExpr}));\n`
             : `out += __ctx.include(${partialExpr}, scope);\n`;
         } else if (stmt.startsWith('__BLOCK__:')) {
           const blockName = stmt.slice(10);
           code += `out += __ctx.renderBlock(${JSON.stringify(blockName)}, scope);\n`
         }else {
           throw new SyntaxError(`[Ninja] Unknown tag: {% ${stmt} %}`);
         }
      }
      cursor = match.index + fullMatch.length;
    }
    const tail = template.slice(cursor);
    if (tail) {
      code += `out += ${JSON.stringify(tail)};\n`;
    }

    code += '}\nreturn out;';
    try {
      const fn = new Function('scope', 'filters', 'escapeHTML', '__ctx', '__super', `with ({ super: __super}) {\n${code}\n}`);
      return (scope, ctx, superFn = () => '') => fn(scope, filters, escapeHTML, ctx, superFn);
    } catch (err) {
      console.error('--- FAILED GENERATED CODE ---\n' + code);
      throw err;
    }
}

function extractBlocksAndExtends(source) {
  let parentTemplate = null;
  let cleaned = source.replace(/^\s*\{%\s*extends\s+(['"`])(.+?)\1\s*%\}/, (_, __, p) => {
    parentTemplate = p;
    return '';
  });

  const rawBlocks = {};
  const blockRegex = /\{%\s*block\s+(\w+)\s*%\}([\s\S]*?)\{%\s*endblock(?:s\s+\1)?\s*%\}/g;

  cleaned = cleaned.replace(blockRegex, (_, blockName, blockContent) => {
    rawBlocks[blockName] = blockContent;
    return `{% __BLOCK__:${blockName} %}`;
  });
  return { parentTemplate, bodyTemplate: cleaned, rawBlocks };
}

export function createNinja(config = {}) {
  const filters = { ...defaultFilters, ...config.filters };
  const cache = new Map();
  
  function compile(template) {
    const { parentTemplate, bodyTemplate, rawBlocks } = extractBlocksAndExtends(template);
    const compiledBlocks = {};
    for (const [name, content] of Object.entries(rawBlocks)) {
      compiledBlocks[name] = compileBody(content, filters);
    }

    const bodyFn = parentTemplate ? null : compileBody(bodyTemplate, filters);
    return {
      parentTemplate, 
      blocks: compiledBlocks,
      render(data = {}, ctx = { include: () => '', renderBlock: () => ''}) {
        if (!bodyFn) return '';
        return bodyFn(data, ctx);
      },
    };
  }

  function engine(filePath, options, callback) {
    try {
      const useCache = Boolean(options.cache);
      const viewsDir = options.settings?.views || path.dirname(filePath);
      const defaultExt = path.extname(filePath) || '.ninja';
      
      function resolveTemplatePath(templateName) {
        let resolved = path.resolve(viewsDir, templateName);
        if (!path.extname(resolved)) resolved += defaultExt;
        return resolved;
      }
      
      function getCompiled(targetPath) {
        let tpl = useCache ? cache.get(targetPath) : null;
        if (!tpl) {
          const source = fs.readFileSync(targetPath, 'utf8');
          tpl = compile(source);
          if (useCache) cache.set(targetPath, tpl);
        }
        return tpl;
      }

      function renderFile(targetPath, currentScope, childBlockChains = {}) {
        const tpl = getCompiled(targetPath);
        const mergedChains = { ...childBlockChains };

        for (const [blockName, blockFn] of Object.entries(tpl.blocks)) {
          mergedChains[blockName] = [...(mergedChains[blockName] || []), blockFn]
        }
        
        if (tpl.parentTemplate) {
          const parentPath = resolveTemplatePath(tpl.parentTemplate);
          return renderFile(parentPath, currentScope, mergedChains);
        }

        const ctx = {
          include(partialName, partialScope) {
            return renderFile(resolveTemplatePath(partialName), partialScope);
          },
          renderBlock(blockName, blockScope) {
            const chain = mergedChains[blockName];
            if (!chain || chain.length === 0) return '';
            let superFn = () => '';
            for (let i = chain.length - 1; i >= 0; i--) {
              const currentBlockFn = chain[i];
              const nextSuper = superFn;
              superFn = () => currentBlockFn(blockScope, ctx, nextSuper);
            }
            return superFn();
          },
        };
        return tpl.render(currentScope, ctx);
      }
      return callback(null, renderFile(filePath, options));
    } catch (err) {
      return callback(err);
    }
  }
  function addFilter(name, fn) {
    filters[name] = fn;
  }
  return { compile, engine, addFilter };
}

const defaultNinja = createNinja();
export const compile = defaultNinja.compile;
export const ninja = defaultNinja.engine;
export default ninja;
