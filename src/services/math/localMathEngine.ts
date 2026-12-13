import { create, all, MathNode } from 'mathjs';
import nerdamer from 'nerdamer';
import type { MathSolveResponse, MathStep } from './types';

const math = create(all, {
  number: 'number',
  precision: 14,
});

// Separate parse-only instance so disabling parse/compile/evaluate on the
// evaluation runtime cannot interfere with internal AST parsing.
const parserMath = create(all, {
  number: 'number',
  precision: 14,
});
const limitedEvaluate = math.evaluate;

const DISABLED_MATH_FUNCTIONS = [
  'import',
  'createUnit',
  'evaluate',
  'parse',
  'simplify',
  'derivative',
  'resolve',
  'compile',
  'chain',
  'help',
  'reviver',
  'zeros',
  'ones',
  'identity',
  'range',
  'kron',
  'map',
  'forEach',
  'filter',
  'apply',
] as const;

const disabledOverrides: Record<string, () => never> = {};
for (const fnName of DISABLED_MATH_FUNCTIONS) {
  disabledOverrides[fnName] = () => {
    throw new Error(`Function ${fnName} is disabled`);
  };
}
// Keep mathjs's internal parse/compile available only to limitedEvaluate by
// disabling them after capturing; math.evaluate invokes compile internally, so
// we block user calls to parse/compile/evaluate via strict AST inspection below.
const runtimeDisabledOverrides: Record<string, () => never> = {};
for (const fnName of DISABLED_MATH_FUNCTIONS) {
  if (fnName === 'parse' || fnName === 'compile' || fnName === 'evaluate') continue;
  runtimeDisabledOverrides[fnName] = disabledOverrides[fnName];
}
// Strict allowlist of safe mathematical functions callable in mathjs evaluation.
const ALLOWED_MATH_FUNCTIONS = new Set<string>([
  'abs', 'acos', 'acosh', 'acot', 'acsc', 'asec', 'asin', 'asinh', 'atan', 'atan2', 'atanh',
  'cbrt', 'ceil', 'combinations', 'cos', 'cosh', 'cot', 'csc', 'cross', 'det', 'dot',
  'exp', 'expm1', 'factorial', 'floor', 'gcd', 'hypot', 'inv', 'lcm', 'ln', 'log', 'log10', 'log2',
  'max', 'mean', 'median', 'min', 'mod', 'norm', 'nthRoot', 'pow', 'round', 'sec', 'sign',
  'sin', 'sinh', 'sqrt', 'std', 'sum', 'tan', 'tanh', 'trace', 'transpose', 'variance',
]);

const originalFactorial = math.factorial;
const originalCombinations = math.combinations;
math.import(
  {
    ...runtimeDisabledOverrides,
    config: () => {
      throw new Error('Function config is disabled');
    },
    factorial: (n: number) => {
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 170) {
        throw new Error('MATH_FACTORIAL_OVERFLOW');
      }
      return originalFactorial(n);
    },
    combinations: (n: number, k: number) => {
      if (typeof n !== 'number' || typeof k !== 'number' || !Number.isInteger(n) || !Number.isInteger(k) || n < 0 || k < 0 || n > 170 || k > n) {
        throw new Error('MATH_COMBINATIONS_OVERFLOW');
      }
      return originalCombinations(n, k);
    },
  },
  { override: true }
);

const DISALLOWED_AST_TYPES = new Set([
  'AssignmentNode',
  'FunctionAssignmentNode',
  'ObjectNode',
  'AccessorNode',
  'BlockNode',
  'RangeNode',
  'ConditionalNode',
]);
const DISALLOWED_CALLS = new Set<string>(DISABLED_MATH_FUNCTIONS);

const SAFE_VAR_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,15}$/;

function assertSafeMathAst(expr: string, allowAssignment = false): void {
  const ast = parserMath.parse(expr);
  let nodeCount = 0;
  let arrayItems = 0;
  ast.traverse((node: MathNode) => {
    nodeCount += 1;
    if (nodeCount > 250) {
      throw new Error('MATH_AST_TOO_COMPLEX');
    }
    if (DISALLOWED_AST_TYPES.has(node.type)) {
      if (!(allowAssignment && node.type === 'AssignmentNode')) {
        throw new Error('MATH_UNSAFE_AST_NODE');
      }
    }
    if (node.type === 'ArrayNode') {
      const items = (node as any).items;
      arrayItems += Array.isArray(items) ? items.length : 0;
      if (arrayItems > 64) {
        throw new Error('MATH_MATRIX_TOO_LARGE');
      }
    }
    if (node.type === 'FunctionNode') {
      const fnName = String((node as any).fn?.name || '');
      if (!fnName || DISALLOWED_CALLS.has(fnName) || !ALLOWED_MATH_FUNCTIONS.has(fnName)) {
        throw new Error('MATH_DISABLED_FUNCTION');
      }
    }
    if (node.type === 'OperatorNode' && (node as any).fn === 'factorial') {
      const arg = (node as any).args?.[0];
      if (arg?.type === 'ConstantNode' && Number(arg.value) > 170) {
        throw new Error('MATH_FACTORIAL_OVERFLOW');
      }
    }
  });
}

const DISALLOWED_SYMBOLIC_FUNCTIONS =
  /\b(?:sum|prod|taylor|expand|factor|defint|integrate|diff|solve|solveEquations|partfrac|laplace|ilt|matrix|vector|matget|vecget|invert|determinant|dot|cross|factorial|resize|random|randomInt|zeros|ones|range|kron|eval|evaluate|import|config)\s*\(/i;

function astHasFreeSymbol(node: MathNode): boolean {
  let hasSym = false;
  node.traverse((child: MathNode) => {
    if (child.type === 'SymbolNode') {
      const name = String((child as any).name || '');
      if (name !== 'pi' && name !== 'e') {
        hasSym = true;
      }
    }
  });
  return hasSym;
}

function assertSafeSymbolicComplexity(expr: string, maxSymbolicExponent = 20): void {
  if (DISALLOWED_SYMBOLIC_FUNCTIONS.test(expr)) {
    throw new Error('MATH_SYMBOLIC_FUNCTION_NOT_ALLOWED');
  }
  // Prevent synchronous event-loop freezes in nerdamer (e.g. /expandir (x+1)^500 or (x+1)^(2*100))
  const expMatches = expr.matchAll(/\^\s*\(?(-?\d+(?:\.\d+)?)\)?/g);
  for (const m of expMatches) {
    if (Math.abs(Number(m[1])) > maxSymbolicExponent) {
      throw new Error('MATH_SYMBOLIC_EXPONENT_TOO_LARGE');
    }
  }
  if (/\^[^,;]*\^/.test(expr)) {
    throw new Error('MATH_SYMBOLIC_NESTED_POWER');
  }

  const segments = expr.split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);
  for (const segment of segments) {
    const sides = segment.includes('=') ? segment.split('=').map((s) => s.trim()) : [segment];
    for (const side of sides) {
      if (!side) throw new Error('MATH_UNSAFE_AST_NODE');
      assertSafeMathAst(side);
      const ast = parserMath.parse(side);
      ast.traverse((node: MathNode) => {
        const isPowOp = node.type === 'OperatorNode' && (node as any).fn === 'pow';
        const isPowFn = node.type === 'FunctionNode' && String((node as any).fn?.name || '') === 'pow';
        if (isPowOp || isPowFn) {
          const expNode: MathNode | undefined = (node as any).args?.[1];
          if (expNode && !astHasFreeSymbol(expNode)) {
            const val = Number(limitedEvaluate(expNode.toString(), {}));
            if (!Number.isFinite(val) || Math.abs(val) > maxSymbolicExponent) {
              throw new Error('MATH_SYMBOLIC_EXPONENT_TOO_LARGE');
            }
          }
        }
      });
    }
  }
}

function safeEvaluate(expr: string): any {
  assertSafeMathAst(expr);
  return limitedEvaluate(expr, {});
}

const SOURCE_LABEL = 'Motor Local (mathjs / nerdamer)';
const MAX_INPUT_LENGTH = 500;

const FORBIDDEN_TOKENS =
  /\b(?:process|require|import|export|eval|evaluate|Function|window|global|globalThis|__proto__|constructor|prototype|child_process|fs|createUnit|zeros|ones|identity|range|kron|reviver|compile|parse|chain|help)\b/i;

const KNOWN_COMMANDS = new Set([
  '/resolver',
  '/sistema',
  '/derivar',
  '/integrar',
  '/limite',
  '/simplificar',
  '/fatorar',
  '/expandir',
  '/matriz',
  '/log',
  '/trig',
  '/cientifica',
]);

export interface ValidatedMathInput {
  valid: boolean;
  normalized: string;
  command?: string;
  error?: string;
}

function hasBalancedDelimiters(input: string): boolean {
  const stack: string[] = [];
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  for (const ch of input) {
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push(ch);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.pop() !== pairs[ch]) return false;
    }
  }
  return stack.length === 0;
}

export function validateMathInput(raw: string): ValidatedMathInput {
  if (typeof raw !== 'string') {
    return { valid: false, normalized: '', error: 'Expressão inválida.' };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, normalized: '', error: 'Digite uma expressão matemática.' };
  }

  if (trimmed.length > MAX_INPUT_LENGTH) {
    return {
      valid: false,
      normalized: '',
      error: `A expressão excede o limite de ${MAX_INPUT_LENGTH} caracteres.`,
    };
  }

  if (FORBIDDEN_TOKENS.test(trimmed)) {
    return {
      valid: false,
      normalized: '',
      error: 'Expressão contém termos não permitidos por segurança.',
    };
  }

  let command: string | undefined;
  let body = trimmed;

  const cmdMatch = trimmed.match(/^(\/[a-zA-ZÀ-ÿ]+)(?:\s+([\s\S]*))?$/);
  if (cmdMatch) {
    const candidate = cmdMatch[1].toLowerCase();
    if (!KNOWN_COMMANDS.has(candidate)) {
      return {
        valid: false,
        normalized: '',
        error: `Comando desconhecido: ${candidate}. Use / para ver os comandos disponíveis.`,
      };
    }
    command = candidate;
    body = (cmdMatch[2] || '').trim();
    if (!body) {
      return {
        valid: false,
        normalized: '',
        command,
        error: `Informe uma expressão após o comando ${command}.`,
      };
    }
  }

  if (!hasBalancedDelimiters(body)) {
    return {
      valid: false,
      normalized: '',
      command,
      error: 'Parênteses ou colchetes desbalanceados na expressão.',
    };
  }

  // Block unsafe JS/mathjs syntax constructs (quotes, object literals, huge factorials)
  if (/["'`{}]/.test(body)) {
    return {
      valid: false,
      normalized: '',
      command,
      error: 'Expressão contém caracteres ou estruturas não permitidas.',
    };
  }
  const factorialMatches = body.matchAll(/(\d+)\s*!/g);
  for (const m of factorialMatches) {
    if (Number(m[1]) > 170) {
      return {
        valid: false,
        normalized: '',
        command,
        error: 'Fatorial excede o limite computacional permitido (máximo 170!).',
      };
    }
  }
  // Reject bare assignment like `a = 5` unless it is an equation (has operators/command)
  if (!command && /^[a-zA-Z]\w*\s*=\s*-?\d+(?:\.\d+)?$/.test(body)) {
    return {
      valid: false,
      normalized: '',
      command,
      error: 'Atribuições simples não são permitidas. Informe uma equação completa.',
    };
  }

  return { valid: true, normalized: body, command };
}

function nerdamerToTex(entity: unknown, fallback = ''): string {
  if (entity && typeof (entity as { toTeX?: () => string }).toTeX === 'function') {
    return (entity as { toTeX: () => string }).toTeX();
  }
  return fallback || String(entity ?? '');
}

function safeToTex(expr: string): string {
  try {
    const parsed: MathNode = parserMath.parse(expr);
    return parsed.toTex({ parenthesis: 'auto' });
  } catch {
    return expr;
  }
}

function formatSimpleFractionLatex(expr: string): string | null {
  const fracMatch = expr.match(/^\s*(-?\d+)\s*\/\s*(-?\d+)\s*$/);
  if (!fracMatch) return null;
  const num = Number(fracMatch[1]);
  const den = Number(fracMatch[2]);
  if (den === 0) return null;
  return `\\frac{${num}}{${den}}`;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function formatDecimal(val: number): string {
  if (Object.is(val, -0)) return '0';
  const rounded = Number(val.toPrecision(12));
  return String(rounded);
}

function formatScientific(val: number): string | undefined {
  if (!Number.isFinite(val) || val === 0) return undefined;
  const abs = Math.abs(val);
  if (abs >= 1e4 || abs < 1e-3) {
    return val.toExponential(4).replace(/\.?0+e/, 'e');
  }
  return undefined;
}

function failResponse(input: string, error: string, command?: string, skipParse = false): MathSolveResponse {
  const safeRaw = typeof input === 'string' ? input.slice(0, MAX_INPUT_LENGTH) : '';
  return {
    ok: false,
    source: 'local',
    sourceLabel: SOURCE_LABEL,
    command,
    input: safeRaw,
    inputLatex: skipParse ? safeRaw : safeToTex(safeRaw),
    exactResult: '',
    exactResultLatex: '',
    steps: [],
    error,
  };
}

function detectMainVariable(expr: string): string {
  const stripped = expr.replace(/\b(?:sin|cos|tan|sec|csc|cot|asin|acos|atan|sqrt|log|ln|exp|abs|pi|e|det|inv|transpose|limit)\b/gi, '');
  const match = stripped.match(/\b([a-zA-Z])\b/);
  return match ? match[1] : 'x';
}

function solveLinearSystem(body: string, originalInput: string, command?: string): MathSolveResponse {
  const equations = body
    .split(/[;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (equations.length < 2 || equations.length > 8) {
    return failResponse(originalInput, 'Informe entre 2 e 8 equações separadas por ";" para resolver o sistema.', command, true);
  }

  try {
    assertSafeSymbolicComplexity(body, 12);
    const solutionObj = (nerdamer as any).solveSystem(equations);
    const solText = String(solutionObj?.toString?.() ?? '');
    // nerdamer 2.0 returns e.g. "[{x => 6, y => 4}]"
    const entryMatches = [...solText.matchAll(/([a-zA-Z]\w*)\s*=>\s*([^,}]+)/g)];
    if (entryMatches.length === 0) {
      return failResponse(originalInput, 'Não foi possível encontrar solução única para o sistema.', command);
    }

    const pairs = entryMatches.map(([, v, val]) => `${v} = ${val.trim()}`);
    const latexPairs = entryMatches.map(([, v, val]) => `${v} = ${safeToTex(val.trim())}`);

    return {
      ok: true,
      source: 'local',
      sourceLabel: SOURCE_LABEL,
      command: command || '/sistema',
      input: originalInput,
      inputLatex: equations.map((eq) => safeToTex(eq)).join(' \\\\ '),
      exactResult: pairs.join(', '),
      exactResultLatex: latexPairs.join(', \\quad '),
      steps: [
        {
          title: 'Equações do sistema',
          expressionLatex: `\\begin{cases} ${equations.map((eq) => safeToTex(eq)).join(' \\\\ ')} \\end{cases}`,
          explanation: 'Organização das equações lineares para eliminação/substituição.',
        },
        {
          title: 'Solução encontrada',
          expressionLatex: latexPairs.join(', \\quad '),
          explanation: 'Valores das incógnitas que satisfazem todas as equações simultaneamente.',
        },
      ],
    };
  } catch {
    return failResponse(originalInput, 'Não foi possível resolver o sistema de equações informado.', command);
  }
}

function solveEquation(body: string, originalInput: string, command?: string): MathSolveResponse {
  const parts = body.split('=');
  if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
    return failResponse(originalInput, 'Formato de equação inválido. Exemplo: 2*x + 6 = 14', command);
  }

  const varName = detectMainVariable(body);
  const lhs = parts[0].trim();
  const rhs = parts[1].trim();
  const normalizedExpr = `(${lhs}) - (${rhs})`;

  try {
    assertSafeSymbolicComplexity(body, 12);
    const expanded = nerdamer(normalizedExpr).expand().text();
    const solved = nerdamer.solve(body, varName);
    const rawText = solved.text().replace(/^[\[{]|[\]}]$/g, '');
    if (!rawText) {
      return failResponse(originalInput, 'Nenhuma solução real ou simbólica encontrada.', command);
    }

    const roots = rawText.split(',').map((r) => r.trim()).filter(Boolean);
    const rootsLatex = roots.map((r) => `${varName} = ${nerdamerToTex(nerdamer(r), r)}`).join(', \\quad ');
    const steps: MathStep[] = [
      {
        title: 'Igualar a zero',
        expressionLatex: `${safeToTex(lhs)} - (${safeToTex(rhs)}) = 0`,
        explanation: `Reorganiza os termos para isolar a incógnita ${varName}.`,
      },
    ];

    // Check quadratic coefficients for Bhaskara explanation when applicable
    try {
      const coeffsText = String((nerdamer as any).coeffs(expanded, varName)?.toString?.() ?? '');
      const coeffList = coeffsText
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((c) => Number(safeEvaluate(c.trim())));
      if (coeffList.length === 3 && coeffList.every((n) => Number.isFinite(n)) && coeffList[2] !== 0) {
        const [c, b, a] = coeffList;
        const delta = b * b - 4 * a * c;
        steps.push({
          title: 'Cálculo do discriminante (Bhaskara)',
          expressionLatex: `\\Delta = (${b})^2 - 4 \\cdot (${a}) \\cdot (${c}) = ${delta}`,
          explanation: 'Aplicação da fórmula de Bhaskara para equação do 2º grau.',
        });
      }
    } catch {
      // Non-polynomial or multi-variable; skip Bhaskara step
    }

    steps.push({
      title: 'Conjunto solução',
      expressionLatex: rootsLatex,
      explanation: `Raízes encontradas para ${varName}.`,
    });

    const decimalList = roots
      .map((r) => {
        try {
          const num = Number(safeEvaluate(r));
          return Number.isFinite(num) ? formatDecimal(num) : null;
        } catch {
          return null;
        }
      })
      .filter((x): x is string => x !== null);

    const exactText = `${varName} = ${roots.join(', ')}`;
    return {
      ok: true,
      source: 'local',
      sourceLabel: SOURCE_LABEL,
      command: command || '/resolver',
      input: originalInput,
      inputLatex: `${safeToTex(lhs)} = ${safeToTex(rhs)}`,
      exactResult: exactText,
      exactResultLatex: rootsLatex,
      decimalApproximation:
        decimalList.length === roots.length && decimalList.join(', ') !== roots.join(', ')
          ? `${varName} ≈ ${decimalList.join(', ')}`
          : undefined,
      steps,
    };
  } catch {
    return failResponse(originalInput, 'Não foi possível resolver esta equação localmente.', command);
  }
}

export function solveWithLocalEngine(rawInput: string, explicitCommand?: string): MathSolveResponse {
  const inputToValidate =
    explicitCommand && !rawInput.trim().startsWith('/')
      ? `${explicitCommand} ${rawInput.trim()}`
      : rawInput;

  const validation = validateMathInput(inputToValidate);
  if (!validation.valid) {
    return failResponse(rawInput, validation.error || 'Entrada inválida.', validation.command, true);
  }

  const { normalized, command } = validation;

  // 1. Systems of equations
  if (command === '/sistema' || (normalized.includes(';') && normalized.includes('='))) {
    return solveLinearSystem(normalized, rawInput, command);
  }

  // 2. Derivatives
  if (command === '/derivar') {
    const parts = normalized.split(',').map((s) => s.trim());
    if (parts.length > 2 || !parts[0]) {
      return failResponse(rawInput, 'Use o formato: /derivar expressão[, variável]', command, true);
    }
    const [exprPart, varPart] = parts;
    const varName = varPart || detectMainVariable(exprPart);
    if (!SAFE_VAR_NAME_RE.test(varName)) {
      return failResponse(rawInput, 'Variável inválida para derivação.', command, true);
    }
    try {
      assertSafeSymbolicComplexity(exprPart, 20);
      const result = nerdamer.diff(exprPart, varName);
      return {
        ok: true,
        source: 'local',
        sourceLabel: SOURCE_LABEL,
        command,
        input: rawInput,
        inputLatex: `\\frac{d}{d${varName}}\\left(${safeToTex(exprPart)}\\right)`,
        exactResult: result.text(),
        exactResultLatex: result.toTeX(),
        steps: [
          {
            title: 'Derivação simbólica',
            expressionLatex: `\\frac{d}{d${varName}}\\left(${safeToTex(exprPart)}\\right) = ${result.toTeX()}`,
            explanation: `Aplicação das regras de derivação em relação à variável ${varName}.`,
          },
        ],
      };
    } catch {
      return failResponse(rawInput, 'Não foi possível calcular a derivada dessa expressão.', command);
    }
  }

  // 3. Integrals
  if (command === '/integrar') {
    const parts = normalized.split(',').map((s) => s.trim());
    if (parts.length > 2 || !parts[0]) {
      return failResponse(rawInput, 'Use o formato: /integrar expressão[, variável]', command, true);
    }
    const [exprPart, varPart] = parts;
    const varName = varPart || detectMainVariable(exprPart);
    if (!SAFE_VAR_NAME_RE.test(varName)) {
      return failResponse(rawInput, 'Variável inválida para integração.', command, true);
    }
    try {
      assertSafeSymbolicComplexity(exprPart, 15);
      const result = nerdamer.integrate(exprPart, varName);
      return {
        ok: true,
        source: 'local',
        sourceLabel: SOURCE_LABEL,
        command,
        input: rawInput,
        inputLatex: `\\int \\left(${safeToTex(exprPart)}\\right)\\,d${varName}`,
        exactResult: `${result.text()} + C`,
        exactResultLatex: `${result.toTeX()} + C`,
        steps: [
          {
            title: 'Primitiva indefinida',
            expressionLatex: `\\int \\left(${safeToTex(exprPart)}\\right)\\,d${varName} = ${result.toTeX()} + C`,
            explanation: `Integração simbólica em relação a ${varName}, acrescentando a constante de integração C.`,
          },
        ],
      };
    } catch {
      return failResponse(rawInput, 'Não foi possível calcular a integral simbólica dessa expressão.', command);
    }
  }

  // 4. Limits
  if (command === '/limite') {
    const parts = normalized.split(',').map((s) => s.trim());
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      return failResponse(rawInput, 'Use o formato: /limite expressão, variável, ponto (ex: /limite sin(x)/x, x, 0)', command, true);
    }
    const [exprPart, varPart, pointPart] = parts;
    if (!SAFE_VAR_NAME_RE.test(varPart)) {
      return failResponse(rawInput, 'Variável inválida para cálculo de limite.', command, true);
    }
    try {
      assertSafeSymbolicComplexity(exprPart, 15);
      assertSafeSymbolicComplexity(pointPart, 15);
      const result = nerdamer(`limit(${exprPart}, ${varPart}, ${pointPart})`);
      const text = result.text();
      if (/Infinity|NaN/i.test(text) && !/oo/i.test(pointPart)) {
        return failResponse(rawInput, 'O limite diverge ou é indefinido no ponto informado.', command);
      }
      const resTex = nerdamerToTex(result, text);
      return {
        ok: true,
        source: 'local',
        sourceLabel: SOURCE_LABEL,
        command,
        input: rawInput,
        inputLatex: `\\lim_{${varPart} \\to ${safeToTex(pointPart)}} ${safeToTex(exprPart)}`,
        exactResult: text,
        exactResultLatex: resTex,
        steps: [
          {
            title: 'Avaliação do limite',
            expressionLatex: `\\lim_{${varPart} \\to ${safeToTex(pointPart)}} ${safeToTex(exprPart)} = ${resTex}`,
            explanation: `Análise do comportamento da função quando ${varPart} tende a ${pointPart}.`,
          },
        ],
      };
    } catch {
      return failResponse(rawInput, 'Não foi possível calcular o limite informado.', command);
    }
  }

  // 5. Factor / Expand
  if (command === '/fatorar') {
    try {
      assertSafeSymbolicComplexity(normalized, 15);
      const result = nerdamer(normalized).factor();
      const resTex = nerdamerToTex(result, result.text());
      return {
        ok: true,
        source: 'local',
        sourceLabel: SOURCE_LABEL,
        command,
        input: rawInput,
        inputLatex: safeToTex(normalized),
        exactResult: result.text(),
        exactResultLatex: resTex,
        steps: [
          {
            title: 'Fatoração algébrica',
            expressionLatex: `${safeToTex(normalized)} = ${resTex}`,
            explanation: 'Decomposição da expressão em fatores irredutíveis.',
          },
        ],
      };
    } catch {
      return failResponse(rawInput, 'Não foi possível fatorar a expressão informada.', command);
    }
  }

  if (command === '/expandir') {
    try {
      assertSafeSymbolicComplexity(normalized, 15);
      const result = nerdamer(normalized).expand();
      const resTex = nerdamerToTex(result, result.text());
      return {
        ok: true,
        source: 'local',
        sourceLabel: SOURCE_LABEL,
        command,
        input: rawInput,
        inputLatex: safeToTex(normalized),
        exactResult: result.text(),
        exactResultLatex: resTex,
        steps: [
          {
            title: 'Expansão algébrica',
            expressionLatex: `${safeToTex(normalized)} = ${resTex}`,
            explanation: 'Aplicação da propriedade distributiva e produtos notáveis.',
          },
        ],
      };
    } catch {
      return failResponse(rawInput, 'Não foi possível expandir a expressão informada.', command);
    }
  }

  // 6. Equations (=)
  if (command === '/resolver' || normalized.includes('=')) {
    return solveEquation(normalized, rawInput, command);
  }

  // 7. Matrices
  if (command === '/matriz' || /\[\[/.test(normalized) || /\b(?:det|inv|transpose)\s*\(/.test(normalized)) {
    try {
      const evaluated = safeEvaluate(normalized);
      const formatted = math.format(evaluated, { precision: 10 });
      const latex = Array.isArray(evaluated?.valueOf?.())
        ? safeToTex(formatted)
        : safeToTex(String(formatted));
      return {
        ok: true,
        source: 'local',
        sourceLabel: SOURCE_LABEL,
        command: command || '/matriz',
        input: rawInput,
        inputLatex: safeToTex(normalized),
        exactResult: formatted,
        exactResultLatex: latex,
        steps: [
          {
            title: 'Operação matricial',
            expressionLatex: `${safeToTex(normalized)} = ${latex}`,
            explanation: 'Cálculo executado com álgebra linear exata/numérica.',
          },
        ],
      };
    } catch {
      return failResponse(rawInput, 'Erro ao calcular operação com matriz. Exemplo: det([[1, 2], [3, 4]])', command);
    }
  }

  // 8. Pure integer fraction (e.g. 124/4 or 18/24)
  const simpleFracMatch = normalized.match(/^\s*(-?\d+)\s*\/\s*(-?\d+)\s*$/);
  if (simpleFracMatch) {
    const num = Number(simpleFracMatch[1]);
    const den = Number(simpleFracMatch[2]);
    if (den === 0) {
      return failResponse(rawInput, 'Divisão por zero não é definida.', command);
    }
    const divisor = gcd(num, den);
    const sign = den < 0 ? -1 : 1;
    const simpNum = (num * sign) / divisor;
    const simpDen = Math.abs(den) / divisor;
    const decimal = num / den;

    const exactResult = simpDen === 1 ? String(simpNum) : `${simpNum}/${simpDen}`;
    const exactResultLatex = simpDen === 1 ? String(simpNum) : `\\frac{${simpNum}}{${simpDen}}`;
    const steps: MathStep[] =
      simpDen === 1
        ? [
            {
              title: 'Divisão exata',
              expressionLatex: `\\frac{${num}}{${den}} = ${simpNum}`,
              explanation: `${num} é divisível por ${den}, resultando exatamente em ${simpNum}.`,
            },
          ]
        : [
            {
              title: 'Simplificação pelo MDC',
              expressionLatex: `\\frac{${num}}{${den}} = \\frac{${num} \\div ${divisor}}{${den} \\div ${divisor}} = ${exactResultLatex}`,
              explanation: `Dividimos numerador e denominador pelo máximo divisor comum (${divisor}).`,
            },
          ];

    return {
      ok: true,
      source: 'local',
      sourceLabel: SOURCE_LABEL,
      command,
      input: rawInput,
      inputLatex: formatSimpleFractionLatex(normalized) || safeToTex(normalized),
      exactResult,
      exactResultLatex,
      decimalApproximation: simpDen === 1 ? undefined : formatDecimal(decimal),
      steps,
    };
  }

  // 9. General numeric & symbolic evaluation
  try {
    // Try symbolic first if expression has free variables
    const hasVariable = /[a-zA-Z]/.test(
      normalized.replace(/\b(?:sin|cos|tan|sec|csc|cot|asin|acos|atan|sinh|cosh|tanh|sqrt|cbrt|log|log10|log2|ln|exp|abs|floor|ceil|round|sign|min|max|gcd|lcm|mod|pow|hypot|factorial|combinations|pi|e)\b/gi, '')
    );

    if (!hasVariable) {
      const numericVal = safeEvaluate(normalized);
      if (typeof numericVal === 'number') {
        if (!Number.isFinite(numericVal) || Number.isNaN(numericVal)) {
          return failResponse(rawInput, 'Divisão por zero ou resultado indefinido.', command);
        }

        // Try exact symbolic form via nerdamer for expressions like sin(pi/6) or 1/3 + 1/6
        let exactText = formatDecimal(numericVal);
        let exactLatex = exactText;
        try {
          const sym = nerdamer(normalized).evaluate();
          const symText = sym.text();
          if (symText && !/Infinity|NaN|i\b/i.test(symText) && symText.length <= 40) {
            exactText = symText;
            exactLatex = nerdamerToTex(sym, symText);
          }
        } catch {
          // Keep numeric result
        }

        const decStr = formatDecimal(numericVal);
        const sciStr = formatScientific(numericVal);
        const decimalApprox = exactText !== decStr ? decStr : sciStr;

        return {
          ok: true,
          source: 'local',
          sourceLabel: SOURCE_LABEL,
          command,
          input: rawInput,
          inputLatex: formatSimpleFractionLatex(normalized) || safeToTex(normalized),
          exactResult: exactText,
          exactResultLatex: exactLatex,
          decimalApproximation: decimalApprox,
          steps: [
            {
              title: 'Avaliação da expressão',
              expressionLatex: `${safeToTex(normalized)} = ${exactLatex}`,
              explanation: 'Cálculo exato respeitando a ordem de precedência dos operadores.',
            },
          ],
        };
      }
    }

    // Symbolic simplification
    assertSafeMathAst(normalized);
    assertSafeSymbolicComplexity(normalized, 15);
    const simplified = nerdamer(normalized);
    const simpTex = nerdamerToTex(simplified, simplified.text());
    return {
      ok: true,
      source: 'local',
      sourceLabel: SOURCE_LABEL,
      command: command || '/simplificar',
      input: rawInput,
      inputLatex: safeToTex(normalized),
      exactResult: simplified.text(),
      exactResultLatex: simpTex,
      steps: [
        {
          title: 'Simplificação algébrica',
          expressionLatex: `${safeToTex(normalized)} = ${simpTex}`,
          explanation: 'Agrupamento de termos semelhantes e simplificação simbólica.',
        },
      ],
    };
  } catch {
    return failResponse(
      rawInput,
      'Não foi possível interpretar esta expressão. Verifique a sintaxe (ex: use * para multiplicação, como 2*x).',
      command
    );
  }
}
