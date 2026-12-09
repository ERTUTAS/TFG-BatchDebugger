import * as fs from "fs";
import Parser from "tree-sitter";
import * as p from "path";

const INSTRUMENTABLE_NODES = new Set([
  "variable_assignment",
  "echo_off",
  "if_stmt",
  "for_stmt",
  "call_stmt",
  "goto_stmt",
  "exit_stmt",
  "pipe_stmt",
  "setlocal_stmt",
  "endlocal_stmt",
  "cmd",
]);

const INPUT_COMMANDS_NAMES = new Set(["pause", "choice"]);
const filesBeingInstrumented = new Set<string>();
export const instrumentedFiles = new Set<string>();

const PIPE_TMP_FILE = (tmpDir: string, num: number) =>
  `${tmpDir}\\pipe_${num}.tmp`;

export const DEBUG_VAR: string = "__BATCH_DEBUG_VAR__";
export const TRACE_LINE: string = "__TRACE_LINE__";
export const PIPE_TRACE_LINE: string = "__PIPE_TRACE_LINE__";
export const PIPE_OUT_START: string = "__PIPE_OUT_START__";
export const PIPE_OUT_END: string = "__PIPE_OUT_END__";
export const VARS_START: string = "__VARS_START__";
export const VARS_END: string = "__VARS_END__";
export const FOR_VAR: string = "__FOR_VAR__";
export const FOR_END: string = "__FOR_END__";
export const INPUT_LINE_START: string = "__INPUT_LINE_START__";
export const INPUT_LINE_END: string = "__INPUT_LINE_END__";
export const CALL_START: string = "__CALL_START__";
export const CALL_END: string = "__CALL_END__";
export const FILE_START: string = "__FILE_START__";
export const FILE_END: string = "__FILE_END__";
export type inputKind = "set" | "choice" | "pause";

/*
Evita que TypeScript convierta import() en require()
cuando el proyecto se compila como CommonJS.
*/
const nativeImport = new Function("specifier", "return import(specifier)") as (
  specifier: string,
) => Promise<any>;

/**
 * Instrumenta un archivo .bat para facilitar su depuración
 *
 * @param path Path de archivo .bat
 * @param tmpDir Directorio en tmp donde se guardan los pipes temporales
 * @returns Archivo .bat modificado para facilitar su depuracion
 */
export async function instrumentBatch(
  path: string,
  tmpDir: string,
): Promise<string> {
  const normalizedPath = p.resolve(path);
  const instrumentedPath = normalizedPath + ".instrumented.bat";

  if (filesBeingInstrumented.has(normalizedPath)) {
    return instrumentedPath;
  }

  filesBeingInstrumented.add(normalizedPath);
  const originalCode = fs.readFileSync(path, "utf8");
  const lines = originalCode.split(/\r?\n/);

  // Creacion del parser de Tree-sitter para Batch
  const batchModule = await nativeImport("tree-sitter-batch");
  const Batch = batchModule.default ?? batchModule;

  const parser = new Parser();
  parser.setLanguage(Batch);
  const tree = parser.parse(originalCode);

  // Muestra arbol en consola para comprobacion
  console.log(tree.rootNode.toString());

  // Conjuntos para almacenar las lineas a instrumentar, lineas de entrada y los nombres de variables
  const linesToInstrument = new Set<number>();
  const inputLines = new Map<number, inputKind>();
  const pipeLines = new Map<number, [string, number, number][]>();
  const batchVariableNames = new Set<string>();
  const callTargets = new Map<number, string>();
  const dynamicCallTargets = new Map<number, string>();

  visitAst(
    tree.rootNode,
    linesToInstrument,
    inputLines,
    pipeLines,
    batchVariableNames,
    callTargets,
    dynamicCallTargets,
  );

  const forBlocks: {
    startRow: number;
    endRow: number;
    variable: string;
  }[] = [];

  collectForBlocks(tree.rootNode, forBlocks);

  // Instrumentar los archivos externos llamados desde este Batch.
  const instrumentedCalls = await instrumentExternalCalls(
    callTargets,
    normalizedPath,
    tmpDir,
  );

  const out: string[] = [];
  let pipeTmpCont = 0;
  out.push(`@echo ${FILE_START}:${path}`);

  // Hace un echo de todas las variables detectadas en el script completo al inicio
  if (batchVariableNames.size > 0) {
    for (const variableName of batchVariableNames) {
      out.push(`@echo ${DEBUG_VAR}:${variableName}`);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    // Si nos encontramos una linea hacemos echo para indicar el numero de linea
    // y hacemos un pause para que el runtime pueda usar breakpoints
    if (linesToInstrument.has(i)) {
      out.push(`@echo ${TRACE_LINE}:${i + 1}`);
      out.push("@pause >nul");
    }

    // Si se espera una entrada de usuario hacemos echo para indicar el numero de linea
    // y asi en runtime se abre un pipe para pasar la entrada de usuario al proceso CMD
    if (inputLines.has(i)) {
      const kind: inputKind = inputLines.get(i)!;
      out.push(`@echo ${INPUT_LINE_START}:${kind}`);
    }

    // Marcar punto de inicio de call
    const callTarget = callTargets.get(i + 1);
    const dynamicCallTarget = dynamicCallTargets.get(i + 1);
    if (callTarget) {
      out.push(`@echo ${CALL_START}:${i + 1}:${callTarget}`);
    } else if (dynamicCallTarget) {
      out.push(`@echo ${CALL_START}:${i + 1}:${dynamicCallTarget}`);
    }

    // Marcar el final del archivo antes de ejecutar exit /b.
    if (/^exit\s+\/b(?:\s|$)/i.test(lines[i])) {
      out.push(`@echo ${FILE_END}:${path}`);
    }

    const instrumentedCall = instrumentedCalls.get(i + 1);
    if (instrumentedCall) {
      const callTarget = callTargets.get(i + 1);
      if (callTarget) {
        const originalTarget = lines[i].includes(`"${callTarget}"`)
          ? `"${callTarget}"`
          : callTarget;

        out.push(lines[i].replace(originalTarget, `"${instrumentedCall}"`));
      } else {
        out.push(lines[i]);
      }
    } else {
      // Se comprueba si la linea actual es un pipe, para en caso de serlo, instrumetarla
      // en varias lineas o si no sacar la linea tal cual al output
      if (!pipeLines.has(i)) {
        out.push(lines[i]);
      } else {
        pipeTmpCont = instrumentPipe(
          i,
          pipeLines.get(i)!,
          tmpDir,
          pipeTmpCont,
          out,
        );
      }
    }

    if (inputLines.has(i)) {
      out.push("@echo.");
      out.push(`@echo ${INPUT_LINE_END}`);
    }

    // Marcar punto de retorno de call
    if (callTarget) {
      out.push(`@echo ${CALL_END}:${i + 1}:${callTarget}`);
    } else if (dynamicCallTarget) {
      out.push(`@echo ${CALL_END}:${i + 1}:${dynamicCallTarget}`);
    }

    // Capturar la variable al comienzo de cada iteración.
    for (const block of forBlocks) {
      if (block.startRow === i) {
        out.push(`@echo ${FOR_VAR}:${block.variable}=%%${block.variable}`);
      }

      // Eliminar la variable cuando termina el bloque FOR.
      if (block.endRow === i) {
        out.push(`@echo ${FOR_END}:${block.variable}`);
      }
    }

    // Tras escribir cada linea para que se ejecute de normal, añadimos un bloque
    // que muestra todas las variables para controlar si alguna de las declaradas ha
    // cambiado valor y así poder añadirla en el map de depuradores en el runtime
    if (linesToInstrument.has(i)) {
      out.push(`@echo ${VARS_START}`);
      out.push("@set");
      out.push(`@echo ${VARS_END}`);
    }
  }

  out.push(`@echo ${FILE_END}:${path}`);
  fs.writeFileSync(instrumentedPath, out.join("\r\n"));
  instrumentedFiles.add(instrumentedPath);
  filesBeingInstrumented.delete(normalizedPath);
  return instrumentedPath;
}

/**
 * Visita los nodos del AST y determina qué líneas instrumentar y qué variables extraer
 *
 * @param node Nodo del AST
 * @param linesToInstrument Conjunto de líneas a instrumentar
 * @param inputLines Conjunto de líneas que contienen comandos de entrada
 * @param batchVariableNames Conjunto de nombres de variables
 */
function visitAst(
  node: Parser.SyntaxNode,
  linesToInstrument: Set<number>,
  inputLines: Map<number, inputKind>,
  pipeLines: Map<number, [string, number, number][]>,
  batchVariableNames: Set<string>,
  callTargets: Map<number, string>,
  dynamicCallTargets: Map<number, string>,
): void {
  if (!node.isMissing) {
    if (INSTRUMENTABLE_NODES.has(node.type)) {
      linesToInstrument.add(node.startPosition.row);
    }

    if (isInputCommand(node)) {
      const kind: inputKind = node.firstChild?.text as inputKind;
      inputLines.set(node.startPosition.row, kind);
    }

    if (node.type === "pipe_stmt") {
      const commands = node.children.filter((child) => child.type === "cmd");
      if (pipeLines.has(node.startPosition.row)) {
        let cmdsAlreadyOnMap: [string, number, number][];
        cmdsAlreadyOnMap = pipeLines.get(node.startPosition.row)!;
        for (let cmd of commands.reverse()) {
          cmdsAlreadyOnMap.unshift([
            cmd.text,
            cmd.startPosition.column,
            cmd.endPosition.column,
          ]);
        }
      } else {
        pipeLines.set(
          node.startPosition.row,
          commands.map((cmd) => [
            cmd.text,
            cmd.startPosition.column,
            cmd.endPosition.column,
          ]),
        );
      }
    }

    if (node.type === "call_stmt") {
      const target = getCallTarget(node);
      const line = node.startPosition.row + 1;
      if (target) {
        if (target.includes("%") || target.includes("!")) {
          dynamicCallTargets.set(line, target);
        } else {
          callTargets.set(line, target);
        }
      }
    }
    extractVariables(node, batchVariableNames);
  }

  for (const child of node.children) {
    visitAst(
      child,
      linesToInstrument,
      inputLines,
      pipeLines,
      batchVariableNames,
      callTargets,
      dynamicCallTargets,
    );
  }
}

/**
 * Extrae del nodo del AST en caso de que el tipo sea de asignacion de variable, el nombre
 * de la variable y lo añade al conjunto de nombres de variables batchVariableNames
 *
 * @param node Nodo del AST del que se extrae la variable
 * @param batchVariableNames Conjunto de nombres de variables
 */
function extractVariables(
  node: Parser.SyntaxNode,
  batchVariableNames: Set<string>,
): void {
  if (node.type !== "variable_assignment") {
    return;
  }

  const line = node.text;
  for (const child of node.children) {
    if (child.type === "variable_name") {
      let variableName;
      if (child.previousSibling && child.previousSibling.type === '"') {
        // Los set que van entre comillas si que guardan los espacios al final del
        // nombre de variable antes del igual en el campo text
        variableName = child.text;
      } else {
        // En el caso contrario cogemos en que momento empieza el igual para coger
        // esos espacios que pueda haber en el nombre de variable
        const equalColumnStart = child.nextSibling?.startPosition.column;
        variableName = line.slice(child.startPosition.column, equalColumnStart);
      }

      if (variableName.length > 0) {
        batchVariableNames.add(variableName);
      }
    } else if (child.type === "arithmetic_assignment") {
      const arithmeticChild = child.lastChild;
      if (arithmeticChild && arithmeticChild.type === "arithmetic_expression") {
        const expressions = arithmeticChild.text.split(",");
        for (const expr of expressions) {
          const variableName = expr.split(/[=+\-*/%<>&^|]/)[0].trim();
          if (variableName.length > 0) {
            batchVariableNames.add(variableName);
          }
        }
      }
    } else if (child.type === "prompt_assignment") {
      for (const promptChild of child.children) {
        if (promptChild && promptChild.type === "variable_name") {
          const equalColumnStart =
            promptChild.nextSibling?.startPosition.column;
          const variableName = line.slice(
            promptChild.startPosition.column,
            equalColumnStart,
          );
          batchVariableNames.add(variableName);
          break;
        }
      }
    }
  }
}

/**
 * Recorre los nodos del AST para detectar las estructuras FOR que contienen
 * un bloque de instrucciones entre paréntesis y extrae su variable de iteración,
 * junto con las líneas de inicio y fin del bloque.
 *
 * @param node Nodo del AST que se está visitando
 * @param forBlocks Conjunto de bloques FOR detectados con su variable y límites
 */
function collectForBlocks(
  node: Parser.SyntaxNode,
  forBlocks: {
    startRow: number;
    endRow: number;
    variable: string;
  }[],
): void {
  if (node.type === "for_stmt") {
    const variableNode = node.children.find(
      (child) => child.type === "for_variable",
    );

    const blockNode = node.children.find(
      (child) => child.type === "parenthesized",
    );

    if (
      variableNode &&
      blockNode &&
      blockNode.startPosition.row < blockNode.endPosition.row
    ) {
      forBlocks.push({
        startRow: blockNode.startPosition.row,
        endRow: blockNode.endPosition.row,
        variable: variableNode.text.trim().replace(/^%+/, ""),
      });
    }
  }

  for (const child of node.children) {
    collectForBlocks(child, forBlocks);
  }
}

/**
 * Instrumenta un pipe en comandos independientes para que cada comando se ejecute
 * por separado y se pueda depurar. Devuelve el nuevo contador de archivos temporales
 * para pipes.
 *
 * @param nLine Numero de linea
 * @param commands Los comandos que componen el pipe
 * @param tmpDir Directorio en tmp donde se guardan los pipes temporales
 * @param pipeTmpCont Numero de archivos temporales para pipe actuales
 * @param out La salida instrumenteBatch
 */
function instrumentPipe(
  nLine: number,
  commands: [string, number, number][],
  tmpDir: string,
  pipeTmpCont: number,
  out: string[],
): number {
  for (const [i, [cmd, startCol, endCol]] of commands.entries()) {
    out.push(`@echo ${PIPE_TRACE_LINE}:${nLine + 1}:${startCol}:${endCol}`);
    out.push("@pause >nul");
    if (i === 0) {
      out.push(`${cmd} > "${PIPE_TMP_FILE(tmpDir, pipeTmpCont)}"`);
    } else {
      out.push(
        `@type "${PIPE_TMP_FILE(tmpDir, pipeTmpCont - 1)}" | ${cmd} > "${PIPE_TMP_FILE(tmpDir, pipeTmpCont)}"`,
      );
    }

    let lastPipe = i === commands.length - 1;
    out.push(`@echo ${PIPE_OUT_START}${lastPipe ? ":last" : ""}`);
    out.push(`@type "${PIPE_TMP_FILE(tmpDir, pipeTmpCont)}"`);
    out.push(`@echo ${PIPE_OUT_END}`);
    pipeTmpCont++;
  }

  return pipeTmpCont;
}

/**
 * Extrae el destino de una instrucción CALL a partir del texto del nodo del AST.
 *
 * @param node Nodo CALL del AST del que se extraerá el destino
 * @returns Destino de la llamada o undefined si no se encuentra
 */
function getCallTarget(node: Parser.SyntaxNode): string | undefined {
  const match = node.text.trim().match(/^call\s+(?:"([^"]+)"|(\S+))/i);
  return match?.[1] ?? match?.[2];
}

function isInputCommand(node: Parser.SyntaxNode): boolean {
  // El primer hijo del tipo cmd es el nodo de nombre del comando
  // En caso de que no sea un cmd, puede ser un set con /p
  return (
    (node.type === "cmd" &&
      node.firstChild !== null &&
      INPUT_COMMANDS_NAMES.has(node.firstChild.text)) ||
    (node.type === "variable_assignment" &&
      node.children[1].type === "prompt_assignment")
  );
}

/**
 * Instrumenta los archivos externos a los que apunta el conjunto de llamadas CALL.
 *
 * @param callTargets Llamadas CALL detectadas en el archivo.
 * @param sourcePath Ruta del archivo Batch que contiene las llamadas.
 * @param tmpDir Directorio en tmp donde se guardan los pipes temporales
 * @returns Mapa que relaciona cada línea CALL con la ruta instrumentada.
 */
async function instrumentExternalCalls(
  callTargets: Map<number, string>,
  sourcePath: string,
  tmpDir: string,
): Promise<Map<number, string>> {
  const instrumentedCalls = new Map<number, string>();

  for (const [line, target] of callTargets) {
    const isExternalFile =
      !target.startsWith(":") && /\.(bat|cmd)$/i.test(target);

    if (isExternalFile) {
      const targetPath = p.isAbsolute(target)
        ? target
        : p.resolve(p.dirname(sourcePath), target);

      if (fs.existsSync(targetPath)) {
        const externalInstrumentedPath = await instrumentBatch(
          targetPath,
          tmpDir,
        );
        instrumentedCalls.set(line, externalInstrumentedPath);
      }
    }
  }

  return instrumentedCalls;
}
