import { EventEmitter } from "events";
import { spawn, ChildProcess } from "child_process";
import {
  instrumentBatch,
  instrumentedFiles,
  DEBUG_VAR,
  TRACE_LINE,
  PIPE_TRACE_LINE,
  PIPE_OUT_START,
  PIPE_OUT_END,
  VARS_START,
  VARS_END,
  FOR_VAR,
  FOR_END,
  INPUT_LINE_START,
  INPUT_LINE_END,
  CALL_START,
  CALL_END,
  FILE_START,
  FILE_END,
  inputKind,
} from "./batchInstrumenter";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export interface FileAccessor {
  isWindows: boolean;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, contents: Uint8Array): Promise<void>;
}

export interface IRuntimeBreakpoint {
  id: number;
  line: number;
  verified: boolean;
}

interface IRuntimeStepInTargets {
  id: number;
  label: string;
}

interface IRuntimeStackFrame {
  index: number;
  name: string;
  file: string;
  line: number;
  column?: number;
  endColumn?: number;
  instruction?: number;
}

interface IRuntimeStack {
  count: number;
  frames: IRuntimeStackFrame[];
}

interface RuntimeDisassembledInstruction {
  address: number;
  instruction: string;
  line?: number;
}

export type IRuntimeVariableType =
  | number
  | boolean
  | string
  | RuntimeVariable[];

export class RuntimeVariable {
  private _memory?: Uint8Array;

  public reference?: number;

  public get value() {
    return this._value;
  }

  public set value(value: IRuntimeVariableType) {
    this._value = value;
    this._memory = undefined;
  }

  public get memory() {
    if (this._memory === undefined && typeof this._value === "string") {
      this._memory = new TextEncoder().encode(this._value);
    }
    return this._memory;
  }

  constructor(
    public readonly name: string,
    private _value: IRuntimeVariableType,
  ) {}

  public setMemory(data: Uint8Array, offset = 0) {
    const memory = this.memory;
    if (!memory) {
      return;
    }

    memory.set(data, offset);
    this._memory = memory;
    this._value = new TextDecoder().decode(memory);
  }
}

interface Word {
  name: string;
  line: number;
  index: number;
}

export function timeout(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/*
Este es un entorno de ejecución para el 
depurador de Batch. Se ejecuta en un subproceso separado y se 
comunica con el depurador a través de eventos.
*/
export class BatchRuntime extends EventEmitter {
  // El archivo inicial que estamos 'depurando'.
  private _sourceFile: string = "";
  public get sourceFile() {
    return this._sourceFile;
  }
  // Pila de archivos que se han llamado con CALL.
  private fileStack: string[] = [];
  private sourceContextStack: {
    sourceFile: string;
    sourceLines: string[];
    instructions: Word[];
    starts: number[];
    ends: number[];
    currentLine: number;
  }[] = [];

  private variables = new Map<string, RuntimeVariable>();
  private batchVariableNames = new Set<string>();

  // El contenido (las líneas) del archivo.
  private sourceLines: string[] = [];
  private instructions: Word[] = [];
  private starts: number[] = [];
  private ends: number[] = [];

  // Esta es la siguiente línea que se 'ejecutará'.
  private _currentLine = 0;
  private get currentLine() {
    return this._currentLine;
  }
  private set currentLine(x) {
    this._currentLine = x;
    this.instruction = this.starts[x];
  }

  private _currentColumn: number | undefined;
  private get currentColumn() {
    return this._currentColumn;
  }
  private set currentColumn(x) {
    this._currentColumn = x;
  }

  private _currentColumnEnd: number | undefined;
  private get currentColumnEnd() {
    return this._currentColumnEnd;
  }
  private set currentColumnEnd(x) {
    this._currentColumnEnd = x;
  }

  // Esta es la siguiente instrucción que se 'ejecutará'.
  public instruction = 0;

  // Mapa de sourceFile a un conjunto de IRuntimeBreakpoint.
  private breakPoints = new Map<string, IRuntimeBreakpoint[]>();

  // Todas las direcciones de los puntos de interrupción de instrucciones.
  private instructionBreakpoints = new Set<number>();

  // Como queremos enviar eventos de puntos de interrupción, asignaremos un ID a cada evento
  // para que la interfaz pueda asociar los eventos con los puntos de interrupción.
  private breakpointId = 1;

  private breakAddresses = new Map<string, string>();

  private namedException: string | undefined;
  private otherExceptions = false;

  private cmdProcess?: ChildProcess;
  private instrumentedPath?: string;
  private pipesTempDir?: string;

  // Variables para controlar la simulación del depurador
  private isStepping = false;
  private stopOnEntryRequested = false;
  private isCollectingVariables = false;
  private isCollectingPipeOutput = false;
  private lastPartOfPipeOutput = false;
  private lastPipeTmpName: string | null = null; // TODO igual poner ademas de return el comando que se ejecuto
  private returnValueTTL = 0;
  private stdoutBuffer = "";
  private collectorBuffer = "";
  private isWaitingForInput = false;
  private inputKind: inputKind | null = null;

  // Almacena las líneas de retorno de las subrutinas CALL activas.
  private callStack: IRuntimeStackFrame[] = [];
  // Profundidad de la pila a la que debe regresar Step Out.
  private stepOutTargetDepth: number | undefined;
  // Profundidad de la pila en la que se inició Step Over.
  private stepOverTargetDepth: number | undefined;

  // Cola de salida para procesar asíncronamente las líneas
  private outputQueue: string[] = [];
  private isPaused = false;
  private isProcessExited = false;

  constructor(private fileAccessor: FileAccessor) {
    super();
  }

  /*
	 Comenzar a ejecutar un programa.
	 */
  public async start(
    program: string,
    stopOnEntry: boolean,
    debug: boolean,
  ): Promise<void> {
    // Cargar archivo
    this._sourceFile = this.normalizePathAndCasing(program);
    await this.loadSource(program);

    this.stopOnEntryRequested = stopOnEntry;
    this.isStepping = false;

    this.callStack.length = 0;
    this.stepOutTargetDepth = undefined;
    this.stepOverTargetDepth = undefined;

    this.pipesTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "batch-dbg-pipes-"),
    );
    // Lanzamos el cmd.exe y que ejecute el archivo instrumentado
    this.instrumentedPath = await instrumentBatch(program, this.pipesTempDir);
    this.cmdProcess = spawn("cmd.exe", ["/C", this.instrumentedPath]);

    // Escuchamos la salida estándar del CMD
    this.cmdProcess.stdout?.on("data", (data) => {
      this.handleStdout(data);
    });

    this.cmdProcess.stderr?.on("data", (data) => {
      this.sendEvent(
        "output",
        "err",
        data.toString(),
        this._sourceFile,
        this.currentLine,
      );
    });

    this.cmdProcess.on("close", () => {
      if (this.stdoutBuffer.length > 0) {
        this.outputQueue.push(this.stdoutBuffer);
        this.stdoutBuffer = "";
      }
      this.isProcessExited = true;
      this.processQueue(); // Asegurarnos de limpiar la cola antes de terminar
    });

    this.cmdProcess.on("error", (err) => {
      this.sendEvent(
        "output",
        "err",
        `Error en cmd.exe: ${err.message}\n`,
        this._sourceFile,
        this.currentLine,
      );
      this.cleanupTempFile();
      this.sendEvent("end");
    });
  }

  /*
	 Procesar la salida estándar del proceso CMD.
	 */
  private handleStdout(data: Buffer | string) {
    this.stdoutBuffer += data.toString();
    const lines = this.stdoutBuffer.split(/\r?\n/);
    this.stdoutBuffer = lines.pop() ?? "";

    for (const line of lines) {
      this.outputQueue.push(line);
    }
    // Procesar la cola si el depurador no está pausado
    this.processQueue();
  }

  /*
   Manejar la entrada del usuario.
   */
  public handleInput(input: string) {
    if (this.cmdProcess?.stdin?.writable && this.isWaitingForInput) {
      if (this.inputKind === "pause") {
        input = ""; // Eliminar la basura
      }

      this.cmdProcess.stdin.write(
        input + (this.inputKind === "choice" ? "" : "\n"),
      );
    }
  }

  public get isWaitingForUserInput() {
    return this.isWaitingForInput;
  }

  /*
	 Procesar la cola de salida.
	*/
  private processQueue() {
    if (this.isPaused) {
      return;
    }

    while (this.outputQueue.length > 0) {
      let shouldPause;
      const line = this.outputQueue.shift()!;
      const trimmed = line.trim();

      const prefix = trimmed.split(":")[0];

      switch (prefix) {
        case DEBUG_VAR:
          this.handleDebugVariable(line);
          break;
        case TRACE_LINE:
          // Si tenemos que detener la ejecución, salimos de processQueue
          shouldPause = this.handleTraceLine(line);
          if (shouldPause) {
            return;
          }
          break;
        case PIPE_TRACE_LINE:
          // Si tenemos que detener la ejecución, salimos de processQueue
          shouldPause = this.handleTraceLine(line, true);
          if (shouldPause) {
            return;
          }
          break;
        case PIPE_OUT_START:
          this.isCollectingPipeOutput = true;
          this.lastPartOfPipeOutput = trimmed.includes(":last");
          this.collectorBuffer = "";
          break;
        case PIPE_OUT_END:
          this.handlePipeOutputEnd();
          break;
        case VARS_START:
          // Empieza la muestra de variables, activamos el flag para que las
          // siguientes líneas se acumulen en collectorBuffer
          this.isCollectingVariables = true;
          this.collectorBuffer = "";
          break;
        case VARS_END:
          this.handleVarsEnd();
          break;
        case FOR_VAR:
          this.handleForVariable(line);
          break;
        case FOR_END:
          this.handleForEnd(line);
          break;
        case CALL_START:
          this.handleCallStart(line);
          break;
        case CALL_END:
          this.handleCallEnd();
          break;
        case FILE_START:
          this.handleFileStart(line);
          break;
        case FILE_END:
          this.handleFileEnd();
          break;
        case INPUT_LINE_START:
          this.isWaitingForInput = true;
          this.inputKind = line.split(":")[1] as inputKind;
          this.sendEvent("inputRequest");
          break;
        case INPUT_LINE_END:
          this.isWaitingForInput = false;
          this.inputKind = null;
          break;
        default:
          this.handleDefaultOutput(line);
      }
    }

    // Si estamos esperando input
    if (this.isWaitingForInput && this.stdoutBuffer.length > 0) {
      this.handleDefaultOutput(this.stdoutBuffer);
      this.stdoutBuffer = "";
    }

    if (this.isProcessExited && this.outputQueue.length === 0) {
      this.cleanupTempFile();
      this.sendEvent("end");
    }
  }

  /**
   * Extrae el nombre de la variable de depuración de la línea y lo añade al conjunto de
   * nombres de variables batchVariableNames.
   *
   * @param line Linea de salida que contiene la variable de depuración.
   */
  private handleDebugVariable(line: string): void {
    const variableName = line.substring(`${DEBUG_VAR}:`.length);

    if (variableName.length > 0) {
      this.batchVariableNames.add(variableName.toLowerCase());
    }
  }

  /**
   * Maneja una línea que contiene el número de línea real del script batch.
   *
   * @param line Linea de salida que contiene el número de línea real del script batch.
   * @returns True si la ejecución se detuvo y False si la ejecución continúa.
   */
  private handleTraceLine(line: string, pipeTrace: boolean = false): boolean {
    let lineNum;
    let columnNum: number | undefined;
    let columnNumEnd: number | undefined;
    if (!pipeTrace) {
      lineNum = parseInt(line.substring(`${TRACE_LINE}:`.length), 10);
    } else {
      const parts = line.split(":");
      lineNum = parseInt(parts[1], 10);
      columnNum = parseInt(parts[2], 10);
      columnNumEnd = parseInt(parts[3], 10);
    }

    let stopReason: "entry" | "breakpoint" | "step" | undefined;

    if (
      isNaN(lineNum) ||
      (columnNum !== undefined && isNaN(columnNum)) ||
      (columnNumEnd !== undefined && isNaN(columnNumEnd))
    ) {
      return false;
    }

    // Al acabarse el time to live de la variable retorno (que es por norma general solo
    // la linea siguiente) la eliminamos
    if (this.returnValueTTL <= 0) {
      if (this.variables.has("( return )")) {
        this.variables.delete("( return )");
      }
    } else {
      --this.returnValueTTL;
    }

    this.currentLine = Math.max(0, lineNum - 1);
    this.currentColumn =
      columnNum !== undefined ? Math.max(0, columnNum) : undefined;
    this.currentColumnEnd =
      columnNumEnd !== undefined ? Math.max(0, columnNumEnd) : undefined;

    // Obtener el archivo que está ejecutándose actualmente.
    const currentFile =
      this.fileStack.length > 0
        ? this.normalizePathAndCasing(this.fileStack[this.fileStack.length - 1])
        : this._sourceFile;

    if (this.stopOnEntryRequested) {
      this.stopOnEntryRequested = false;
      stopReason = "entry";
    } else {
      const bps = this.breakPoints.get(currentFile);

      // Comprobar si hay un breakpoint en la línea actual o si estamos en modo paso a paso
      if (bps && bps.some((bp) => bp.line === this.currentLine)) {
        stopReason = "breakpoint";
      } else if (this.isStepping) {
        // En Step Over no nos detenemos dentro de una subrutina
        if (
          this.stepOverTargetDepth === undefined ||
          (this.callStack.length <= this.stepOverTargetDepth && !pipeTrace)
        ) {
          this.isStepping = false;
          this.stepOverTargetDepth = undefined;
          stopReason = "step";
        }
      }
    }

    if (stopReason) {
      this.isPaused = true;

      if (stopReason === "entry") {
        this.sendEvent("stopOnEntry");
      } else if (stopReason === "breakpoint") {
        this.sendEvent("stopOnBreakpoint");
      } else if (stopReason === "step") {
        this.sendEvent("stopOnStep");
      }

      return true;
    } else {
      // Simula la continuación de la ejecución enviando un retorno de carro
      if (this.cmdProcess?.stdin?.writable) {
        this.cmdProcess.stdin.write("\r");
      }
    }

    return false;
  }

  /**
   * Maneja el final de la sección de variables, procesando las variables capturadas y actualizando el mapa de variables.
   */
  private handleVarsEnd(): void {
    this.isCollectingVariables = false;

    const variables = this.collectorBuffer
      .split(/\r?\n/)
      .filter((variableLine) => variableLine.includes("="));

    // Recorremos todas las lineas que contienen variables
    for (const variableLine of variables) {
      const separator = variableLine.indexOf("=");

      if (separator > 0) {
        const name = variableLine.substring(0, separator);
        const value = variableLine.substring(separator + 1);
        const lowerName = name.toLowerCase();

        // Solo cambiamos o añadimos el valor de la variable si es una de las variables
        // que hemos marcado para depuración al principio del script
        if (this.batchVariableNames.has(lowerName)) {
          this.variables.set(lowerName, new RuntimeVariable(name, value));
        }
      }
    }

    this.collectorBuffer = "";
  }

  /**
   * Maneja el final de la salida de un pipe, desactivando la recolección de salida del pipe.
   */
  private handlePipeOutputEnd(): void {
    this.isCollectingPipeOutput = false;
    this.variables.set(
      "( return )",
      new RuntimeVariable("( return )", this.collectorBuffer),
    );
    this.returnValueTTL = 1; // La variable de retorno se mantendrá durante una línea más
    this.lastPartOfPipeOutput = false;
    this.collectorBuffer = "";
  }

  /**
   * Maneja la salida por defecto del proceso CMD.
   * @param line Línea de salida del proceso CMD.
   */
  private handleDefaultOutput(line: string): void {
    // Si estamos mirando la salida del comando set, guardamos en el buffer
    if (this.isCollectingVariables) {
      this.collectorBuffer += line + "\n";
      return;
    }

    // Si estamos mirando la salida de un pipe, guardamos en el buffer
    if (this.isCollectingPipeOutput) {
      this.collectorBuffer += line + "\n";

      // Solo salimos de handelDefaultOption si no es el resultado final del pipe,
      // ya que en ese caso además de guardar en el buffer mostrar en consola como
      // ocurriría en ejecución normal.
      if (!this.lastPartOfPipeOutput) {
        return;
      }
    }

    // En caso contrario enviamos el evento para mostrar por consola lo que vería el usuario
    if (line.length > 0) {
      this.sendEvent(
        "output",
        "out",
        line,
        this._sourceFile,
        this.currentLine,
        0,
      );
    }
  }

  /**
   * Procesa una marca de una variable de iteración FOR,
   * extrae su nombre y valor y la añade o actualiza en el mapa de variables locales.
   * @param line Línea que contiene la marca y el valor de la variable FOR
   */
  private handleForVariable(line: string): void {
    const payload = line.substring(`${FOR_VAR}:`.length);
    const separator = payload.indexOf("=");

    if (separator <= 0) {
      return;
    }

    const name = payload.substring(0, separator).trim();
    const value = payload.substring(separator + 1);

    // Usamos una clave interna distinta para no sobrescribir
    // una variable de entorno que tenga el mismo nombre.
    this.variables.set(
      `__for__${name.toLowerCase()}`,
      new RuntimeVariable(name, value), //`%%${name}`
    );
  }

  /**
   * Procesa la marca que indica el final de un bloque FOR y elimina
   * su variable del mapa de variables locales.
   * @param line Línea que contiene la marca de finalización del FOR
   */
  private handleForEnd(line: string): void {
    const name = line.substring(`${FOR_END}:`.length).trim();

    this.variables.delete(`__for__${name.toLowerCase()}`);
  }

  /**
   * Procesa la marca de inicio de una llamada CALL, extrae el número de línea
   * y lo añade a la pila de llamadas.
   * @param line Línea que contiene la marca de inicio de CALL.
   */
  private handleCallStart(line: string): void {
    const markerData = line.substring(`${CALL_START}:`.length);
    const separatorIndex = markerData.indexOf(":");
    if (separatorIndex < 0) {
      return;
    }
    const currentFile =
      this.fileStack.length > 0
        ? this.normalizePathAndCasing(this.fileStack[this.fileStack.length - 1])
        : this._sourceFile;
    const callLine = parseInt(markerData.substring(0, separatorIndex), 10);
    const callTarget = this.resolveCallTarget(
      markerData.substring(separatorIndex + 1),
    );
    const isExternalFile =
      !callTarget.startsWith(":") && /\.(bat|cmd)$/i.test(callTarget);
    if (isExternalFile) {
      const targetPath = path.isAbsolute(callTarget)
        ? callTarget
        : path.resolve(path.dirname(currentFile), callTarget);

      if (!fs.existsSync(targetPath)) {
        return;
      }
    }
    if (!isNaN(callLine)) {
      const frame: IRuntimeStackFrame = {
        index: this.callStack.length + 1,
        name: `CALL ${callTarget} (línea ${callLine})`,
        file: currentFile,
        line: callLine - 1,
        column: 0,
      };

      this.callStack.push(frame);
    }
  }

  /**
   * Resuelve las variables utilizadas en el destino de una llamada CALL,
   * sustituyendo las referencias por sus valores actuales.
   * @param target Destino de la llamada CALL que puede contener variables.
   * @returns Destino de la llamada con las variables resueltas.
   */
  private resolveCallTarget(target: string): string {
    return target.replace(
      /%([^%]+)%|!([^!]+)!/g,
      (match, percentName, delayedName) => {
        const variableName = (percentName || delayedName).toLowerCase();
        const variable = this.variables.get(variableName);

        return variable ? String(variable.value) : match;
      },
    );
  }

  /**
   * Procesa la marca de finalización de una llamada CALL,
   * elimina la llamada de la pila
   */
  private handleCallEnd(): void {
    if (this.callStack.length > 0) {
      this.callStack.pop();
    }

    // Comprobar si hemos salido del nivel de llamada
    // desde el que se solicitó Step Out.
    if (
      this.stepOutTargetDepth !== undefined &&
      this.callStack.length < this.stepOutTargetDepth
    ) {
      this.stepOutTargetDepth = undefined;
      this.isStepping = true;
    }
  }

  /**
   * Procesa la marca de inicio de un archivo Batch,
   * extrae su ruta y la añade a la pila de archivos activos.
   * @param line Línea que contiene la marca de inicio del archivo.
   */
  private handleFileStart(line: string): void {
    const filePath = line.substring(`${FILE_START}:`.length);
    this.fileStack.push(filePath);
    this.sourceContextStack.push({
      sourceFile: this._sourceFile,
      sourceLines: this.sourceLines,
      instructions: this.instructions,
      starts: this.starts,
      ends: this.ends,
      currentLine: this.currentLine,
    });

    this._sourceFile = this.normalizePathAndCasing(filePath);
    this.initializeContents(fs.readFileSync(filePath));
    this.currentLine = 0;
  }

  /**
   * Procesa la marca de finalización de un archivo Batch,
   * restaura el contexto del archivo anterior
   * y elimina el archivo de la pila de archivos activos.
   */
  private handleFileEnd(): void {
    if (this.fileStack.length > 0) {
      this.fileStack.pop();
    }

    const previousContext = this.sourceContextStack.pop();
    if (previousContext) {
      this._sourceFile = previousContext.sourceFile;
      this.sourceLines = previousContext.sourceLines;
      this.instructions = previousContext.instructions;
      this.starts = previousContext.starts;
      this.ends = previousContext.ends;
      this.currentLine = previousContext.currentLine;
    }
  }

  /**
   * Eliminamos los archivos temporales instrumentados. Esto se llama cuando el proceso de depuración termina o se cierra.
   */
  private cleanupTempFile() {
    for (const file of instrumentedFiles) {
      if (fs.existsSync(file)) {
        try {
          fs.unlinkSync(file);
        } catch (e) {
          // Ignorar si el archivo está bloqueado o ya fue eliminado.
        }
      }
    }
    instrumentedFiles.clear();
    this.instrumentedPath = undefined;

    if (this.pipesTempDir) {
      try {
        fs.rmSync(this.pipesTempDir, {
          recursive: true,
          maxRetries: 3,
        });
      } catch {
        // Ignorar si el directorio no existe ya
      }
      this.pipesTempDir = undefined;
    }
  }

  /**
   * Continuar la ejecución hasta el final o breakpoint.
   */
  public continue() {
    this.isStepping = false;
    this.stepOverTargetDepth = undefined;
    this.stepOutTargetDepth = undefined;
    if (this.isPaused && this.cmdProcess?.stdin?.writable) {
      this.isPaused = false;
      this.cmdProcess.stdin.write("\r");
    }
    this.processQueue();
  }

  /**
   * Avanzar hasta la siguiente línea no vacía sin entrar en subrutinas.
   */
  public stepOver() {
    this.isStepping = true;
    this.stepOverTargetDepth = this.callStack.length;
    this.stepOutTargetDepth = undefined;

    if (this.isPaused && this.cmdProcess?.stdin?.writable) {
      this.isPaused = false;
      this.cmdProcess.stdin.write("\r");
    }

    this.processQueue();
  }

  /*
   * Avanzar dentro de una llamada a call.
   */
  public stepIn(targetId: number | undefined) {
    this.isStepping = true;
    this.stepOverTargetDepth = undefined;
    this.stepOutTargetDepth = undefined;

    if (targetId !== undefined) {
      console.log(`[RUNTIME] Step In solicitado con targetId: ${targetId}`);
    }

    if (this.isPaused && this.cmdProcess?.stdin?.writable) {
      this.isPaused = false;
      this.cmdProcess.stdin.write("\r");
    }

    this.processQueue();
  }

  /*
   * Avanzar fuera de una llamada a call.
   */
  public stepOut() {
    if (this.callStack.length === 0) {
      this.stepOver();
    } else {
      this.isStepping = false;
      this.stepOverTargetDepth = undefined;
      this.stepOutTargetDepth = this.callStack.length;

      if (this.isPaused && this.cmdProcess?.stdin?.writable) {
        this.isPaused = false;
        this.cmdProcess.stdin.write("\r");
      }

      this.processQueue();
    }
  }

  /**
   * Devuelve los posibles destinos de entrada correspondientes a
   * las instrucciones de la línea actual.
   * @param frameId Identificador del marco de pila seleccionado.
   * @returns Lista de posibles destinos de entrada.
   */
  public getStepInTargets(frameId: number): IRuntimeStepInTargets[] {
    const line = this.getLine();
    // Buscamos si la línea actual contiene un comando CALL
    const match = line.match(/^\s*call\s+(?:"([^"]+)"|(\S+))/i);

    if (match) {
      const targetScript = match[1] ?? match[2];
      return [
        {
          id: 1,
          label: `Entrar en ${targetScript}`,
        },
      ];
    }

    // Fallback por defecto si no es un call
    return [];
  }

  /*
   * Detener la ejecución del programa.
   */
  public stop() {
    if (this.cmdProcess) {
      this.cmdProcess.kill();
      this.cmdProcess = undefined;
    }
    this.isPaused = true;
    this.cleanupTempFile();
  }

  /**
   * Devuelve un 'stacktrace' en el que cada 'stackframe' es una  línea.
   */
  public stack(startFrame: number, endFrame: number): IRuntimeStack {
    const frames: IRuntimeStackFrame[] = [];

    frames.push({
      index: 0,
      name: `Línea ${this.currentLine + 1}`,
      file: this._sourceFile,
      line: this.currentLine,
      column: this.currentColumn,
      endColumn: this.currentColumnEnd,
    });

    for (let i = this.callStack.length - 1; i >= 0; i--) {
      const frame = this.callStack[i];

      frames.push({
        index: frames.length,
        name: frame.name,
        file: frame.file,
        line: frame.line,
        column: frame.column,
        endColumn: frame.endColumn,
        instruction: frame.instruction,
      });
    }

    return {
      frames,
      count: frames.length,
    };
  }

  /*
   * Determinar las posibles posiciones de columna de los puntos de interrupción para la línea indicada.
   * Aquí devolvemos la posición inicial de las palabras con más de 8 caracteres.
   */
  public getBreakpoints(path: string, line: number): number[] {
    return this.getWords(line, this.getLine(line))
      .filter((w) => w.name.length > 8)
      .map((w) => w.index);
  }

  /*
   * Establecer un punto de interrupción en el archivo y la línea indicados.
   */
  public async setBreakPoint(
    path: string,
    line: number,
  ): Promise<IRuntimeBreakpoint> {
    path = this.normalizePathAndCasing(path);

    const bp: IRuntimeBreakpoint = {
      verified: true,
      line,
      id: this.breakpointId++,
    };
    let bps = this.breakPoints.get(path);
    if (!bps) {
      bps = new Array<IRuntimeBreakpoint>();
      this.breakPoints.set(path, bps);
    }
    bps.push(bp);

    //await this.verifyBreakpoints(path);

    return bp;
  }

  /*
   * Borrar el punto de interrupción del archivo y la línea indicados.
   */
  public clearBreakPoint(
    path: string,
    line: number,
  ): IRuntimeBreakpoint | undefined {
    const bps = this.breakPoints.get(this.normalizePathAndCasing(path));
    if (bps) {
      const index = bps.findIndex((bp) => bp.line === line);
      if (index >= 0) {
        const bp = bps[index];
        bps.splice(index, 1);
        return bp;
      }
    }
    return undefined;
  }

  public clearBreakpoints(path: string): void {
    this.breakPoints.delete(this.normalizePathAndCasing(path));
  }

  public setDataBreakpoint(
    address: string,
    accessType: "read" | "write" | "readWrite",
  ): boolean {
    const x = accessType === "readWrite" ? "read write" : accessType;

    const t = this.breakAddresses.get(address);
    if (t) {
      if (t !== x) {
        this.breakAddresses.set(address, "read write");
      }
    } else {
      this.breakAddresses.set(address, x);
    }
    return true;
  }

  public clearAllDataBreakpoints(): void {
    this.breakAddresses.clear();
  }

  public setExceptionsFilters(
    namedException: string | undefined,
    otherExceptions: boolean,
  ): void {
    this.namedException = namedException;
    this.otherExceptions = otherExceptions;
  }

  public setInstructionBreakpoint(address: number): boolean {
    this.instructionBreakpoints.add(address);
    return true;
  }

  public clearInstructionBreakpoints(): void {
    this.instructionBreakpoints.clear();
  }

  public async getGlobalVariables(
    cancellationToken?: () => boolean,
  ): Promise<RuntimeVariable[]> {
    let a: RuntimeVariable[] = [];

    for (let i = 0; i < 10; i++) {
      a.push(new RuntimeVariable(`global_${i}`, i));
      if (cancellationToken && cancellationToken()) {
        break;
      }
      await timeout(1000);
    }

    return a;
  }

  public getLocalVariables(): RuntimeVariable[] {
    return Array.from(this.variables, ([name, value]) => value);
  }

  public getLocalVariable(name: string): RuntimeVariable | undefined {
    return this.variables.get(name);
  }

  /**
   * Devolver las palabras del rango de direcciones indicado como "instrucciones".
   */
  public disassemble(
    address: number,
    instructionCount: number,
  ): RuntimeDisassembledInstruction[] {
    const instructions: RuntimeDisassembledInstruction[] = [];

    for (let a = address; a < address + instructionCount; a++) {
      if (a >= 0 && a < this.instructions.length) {
        instructions.push({
          address: a,
          instruction: this.instructions[a].name,
          line: this.instructions[a].line,
        });
      } else {
        instructions.push({
          address: a,
          instruction: "nop",
        });
      }
    }

    return instructions;
  }

  // Métodos privados.

  private getLine(line?: number): string {
    return this.sourceLines[
      line === undefined ? this.currentLine : line
    ].trim();
  }

  private getWords(l: number, line: string): Word[] {
    // Dividir la línea en palabras.
    const WORD_REGEXP = /[a-z]+/gi;
    const words: Word[] = [];
    let match: RegExpExecArray | null;
    while ((match = WORD_REGEXP.exec(line))) {
      words.push({ name: match[0], line: l, index: match.index });
    }
    return words;
  }

  private async loadSource(file: string): Promise<void> {
    if (this._sourceFile !== file) {
      this._sourceFile = this.normalizePathAndCasing(file);
      this.initializeContents(await this.fileAccessor.readFile(file));
    }
  }

  private initializeContents(memory: Uint8Array) {
    const rawContent = new TextDecoder().decode(memory);

    this.sourceLines = rawContent.split(/\r?\n/);

    this.starts = [];
    this.instructions = [];
    this.ends = [];

    for (let l = 0; l < this.sourceLines.length; l++) {
      this.starts.push(this.instructions.length);
      const words = this.getWords(l, this.sourceLines[l]);
      for (let word of words) {
        this.instructions.push(word);
      }
      this.ends.push(this.instructions.length);
    }
  }

  /**
   * Devuelve true cuando se detiene la ejecución.
   */
  private findNextStatement(reverse: boolean, stepEvent?: string): boolean {
    for (
      let ln = this.currentLine;
      reverse ? ln >= 0 : ln < this.sourceLines.length;
      reverse ? ln-- : ln++
    ) {
      // ¿Hay un punto de interrupción en el código fuente?
      const breakpoints = this.breakPoints.get(this._sourceFile);
      if (breakpoints) {
        const bps = breakpoints.filter((bp) => bp.line === ln);
        if (bps.length > 0) {
          // Enviar el evento 'stopped'.
          this.sendEvent("stopOnBreakpoint");

          // Lo siguiente muestra cómo utilizar eventos de 'breakpoint' para actualizar las propiedades de un punto de interrupción en la interfaz.
          // Si el punto de interrupción aún no está verificado, verificarlo ahora y enviar un evento de actualización 'breakpoint'.
          if (!bps[0].verified) {
            bps[0].verified = true;
            this.sendEvent("breakpointValidated", bps[0]);
          }

          this.currentLine = ln;
          return true;
        }
      }

      const line = this.getLine(ln);
      if (line.length > 0) {
        this.currentLine = ln;
        break;
      }
    }
    if (stepEvent) {
      this.sendEvent(stepEvent);
      return true;
    }
    return false;
  }

  /**
   * "Ejecutar una línea" del Markdown del archivo.
   * Devuelve true si la ejecución ha enviado un evento de parada y debe detenerse.
   */
  private executeLine(ln: number, reverse: boolean): boolean {
    // Primero "ejecutar" las instrucciones asociadas a esta línea y comprobar si se alcanza algún punto de interrupción de instrucciones.
    while (
      reverse
        ? this.instruction >= this.starts[ln]
        : this.instruction < this.ends[ln]
    ) {
      reverse ? this.instruction-- : this.instruction++;
      if (this.instructionBreakpoints.has(this.instruction)) {
        this.sendEvent("stopOnInstructionBreakpoint");
        return true;
      }
    }

    const line = this.getLine(ln);

    if (line.length > 0) {
      // Enviar la línea real del script .bat al cmd.exe
      this.cmdProcess?.stdin?.write(`${line}\r\n`);

      // Pedir un volcado de variables usando 'set' y enviar una marca de texto para saber cuándo termina
      //this.isCollectingVariables = true;
      //this.outputBuffer = "";
      // Retornamos true para detener la ejecución sincrónica de Node,
      // ya que ahora dependemos del evento asíncrono 'data' del stdout para continuar.
      return true;
    }

    // No se ha encontrado nada relevante: continuar.
    return false;
  }

  private async verifyBreakpoints(path: string): Promise<void> {
    const bps = this.breakPoints.get(path);
    if (bps) {
      await this.loadSource(path);
      bps.forEach((bp) => {
        if (!bp.verified && bp.line < this.sourceLines.length) {
          const srcLine = this.getLine(bp.line);

          // Si una línea está vacía o empieza por '+', no permitimos establecer un punto de interrupción y lo desplazamos hacia abajo.
          if (srcLine.length === 0 || srcLine.indexOf("+") === 0) {
            bp.line++;
          }
          // Si una línea empieza por '-', no permitimos establecer un punto de interrupción y lo desplazamos hacia arriba.
          if (srcLine.indexOf("-") === 0) {
            bp.line--;
          }
          // No establecer 'verified' en true si la línea contiene la palabra 'lazy'.
          // En este caso, el punto de interrupción se verificará de forma 'lazy' después de alcanzarlo una vez.
          if (srcLine.indexOf("lazy") < 0) {
            bp.verified = true;
            this.sendEvent("breakpointValidated", bp);
          }
        }
      });
    }
  }

  private sendEvent(event: string, ...args: any[]): void {
    setTimeout(() => {
      this.emit(event, ...args);
    }, 0);
  }

  private normalizePathAndCasing(path: string) {
    if (this.fileAccessor.isWindows) {
      return path.replace(/\//g, "\\").toLowerCase();
    } else {
      return path.replace(/\\/g, "/");
    }
  }
}
