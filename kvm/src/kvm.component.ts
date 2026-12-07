/*********************************************************************
 * Copyright (c) Intel Corporation 2023
 * SPDX-License-Identifier: Apache-2.0
 **********************************************************************/
import {
  Component,
  ElementRef,
  OnDestroy,
  viewChild,
  input,
  output,
  inject,
  Renderer2,
  effect,
  signal
} from '@angular/core'
import {
  AMTDesktop,
  AMTKvmDataRedirector,
  RedirectorConfig,
  DataProcessor,
  IDataProcessor,
  KeyBoardHelper,
  MouseHelper,
  Protocol
} from '@device-management-toolkit/ui-toolkit/core'
import * as toolkit from '@device-management-toolkit/ui-toolkit/core'

interface WorkerSession {
  start: (
    bpp: number,
    events: {
      send: (data: string) => void
      ready: (width: number, height: number) => void
      error: (message: string) => void
    }
  ) => void
  push: (data: string) => void
  stop: () => void
  dispose: () => void
}

interface EncodingOption {
  value: number
  viewValue: string
}
interface KeyObject {
  code: number
  down: boolean
}

@Component({
  selector: 'amt-kvm',
  templateUrl: './kvm.component.html',
  styleUrls: ['./kvm.component.css']
})
export class KVMComponent implements OnDestroy {
  private readonly renderer = inject(Renderer2)
  private KEY_SEQUENCE_DELAY_MS = 10
  readonly canvas = viewChild<ElementRef>('canvas')
  readonly device = viewChild.required<string>('device')

  // Canvas properties
  public context: CanvasRenderingContext2D | null = null
  public width = signal(400)
  public height = signal(400)

  // Input properties
  public isFullscreen = input(false)
  public mpsServer = input('')
  public authToken = input('')
  public deviceId = input('')

  // Input/Output properties
  readonly deviceStatus = output<number>()
  readonly deviceConnection = input<boolean>(false)
  readonly selectedEncoding = input<number>(1)
  readonly selectedHotkey = input<string>('')

  // Component state
  module: AMTDesktop | null = null
  redirector: AMTKvmDataRedirector | null = null
  dataProcessor: IDataProcessor | null = null
  mouseHelper: (MouseHelper & { wheel?: (event: WheelEvent) => boolean }) | null = null
  keyboardHelper: KeyBoardHelper | null = null
  selected = signal(1)
  private worker: WorkerSession | null | undefined
  private moveCanvas: HTMLCanvasElement | null = null
  private readonly forwardMouseMove = (event: MouseEvent): void => {
    this.onMousemove(event)
  }
  private isEncodingChange = false
  private readonly RECONNECT_DELAY_MS = 800
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null

  readonly encodings: EncodingOption[] = [
    { value: 1, viewValue: 'RLE 8' },
    { value: 2, viewValue: 'RLE 16' }
  ]

  constructor() {
    effect(() => {
      this.toggleFullscreen()
    })

    // React to deviceConnection changes
    effect(() => {
      const connected = this.deviceConnection()
      if (connected && this.redirector == null && this.reconnectTimer == null && !this.isEncodingChange) {
        console.log('KVMComponent: Device connected, initializing KVM...')
        this.init()
      } else if (!connected && (this.redirector != null || this.reconnectTimer != null)) {
        console.log('KVMComponent: Device disconnected, stopping KVM...')
        this.stopKvm()
      }
    })

    // React to selectedEncoding changes
    effect(() => {
      if (this.selectedEncoding() === this.selected() || !this.deviceConnection()) return
      console.log('KVMComponent: Encoding changed to', this.selectedEncoding())
      const encoding = this.selectedEncoding()
      this.selected.set(encoding)

      // Set flag to prevent connection effect interference
      if (this.redirector != null) {
        this.isEncodingChange = true
        this.onEncodingChange()
      }
    })

    // React to selectedHotkey changes
    effect(() => {
      const hotkey = this.selectedHotkey()
      if (hotkey && this.deviceConnection() && this.keyboardHelper) {
        console.log('KVMComponent: Hotkey triggered:', hotkey)
        this.sendHotkey(hotkey)
      }
    })
  }

  toggleFullscreen(): void {
    const canvasElement = this.canvas()?.nativeElement
    if (!canvasElement) return

    if (this.isFullscreen()) {
      if (canvasElement.requestFullscreen) {
        canvasElement.requestFullscreen()
      }
      this.renderer.addClass(canvasElement, 'fullscreen')
    } else {
      if (document.exitFullscreen && document.fullscreenElement != null) {
        document.exitFullscreen()
      }
      this.renderer.removeClass(canvasElement, 'fullscreen')
    }
    this.mouseHelper?.resetOffsets()
  }

  instantiate(): void {
    const canvas = this.canvas()
    const element = canvas?.nativeElement as HTMLCanvasElement | undefined
    if (element == null) return
    if (this.worker === undefined) {
      const adapter = Reflect.get(toolkit, 'LegacyKvmWorker') as
        | { create: (canvas: HTMLCanvasElement) => WorkerSession | null }
        | undefined
      this.worker = adapter?.create(element) ?? null
    }
    this.context = this.worker == null ? element.getContext('2d') : null
    if (this.worker == null && this.context == null) return
    const config: RedirectorConfig = {
      mode: 'kvm',
      protocol: Protocol.KVM,
      fr: new FileReader(),
      host: this.deviceId(),
      port: 16994,
      user: '',
      pass: '',
      tls: 0,
      tls1only: 0,
      authToken: this.authToken(),
      server: this.mpsServer()
    }
    this.redirector = new AMTKvmDataRedirector(config)
    // Legacy input helpers still read dimensions and protocol readiness on the UI thread.
    this.module = new AMTDesktop(this.context ?? { canvas: element })
    this.mouseHelper = new MouseHelper(this.module, this.redirector, 33)
    this.keyboardHelper = new KeyBoardHelper(this.module, this.redirector)
    this.redirector.onProcessData = this.module.processData.bind(this.module)
    if (this.worker == null) {
      this.redirector.onStart = this.module.start.bind(this.module)
      this.redirector.onNewState = this.module.onStateChange.bind(this.module)
      const processor = new DataProcessor(this.redirector, this.module)
      this.dataProcessor = processor
      this.module.onProcessData = processor.processData.bind(processor)
    } else {
      const worker = this.worker
      const redirector = this.redirector
      const desktop = this.module
      desktop.onProcessData = (data) => worker.push(data)
      redirector.onStart = () => {
        desktop.start()
        worker.start(desktop.bpp, {
          send: (data) => redirector.send(data),
          ready: (width, height) => {
            desktop.state = 4
            desktop.rotation = 0
            desktop.ScreenWidth = desktop.width = desktop.rwidth = width
            desktop.ScreenHeight = desktop.height = desktop.rheight = height
            this.width.set(width)
            this.height.set(height)
          },
          error: (message) => {
            console.error(message)
            redirector.stop()
            this.onRedirectorError()
          }
        })
      }
      redirector.onNewState = (state) => {
        if (state === 0) worker.stop()
      }
    }
    this.redirector.onSendKvmData = this.module.onSendKvmData.bind(this.module)
    this.redirector.onStateChanged = this.onConnectionStateChange.bind(this)
    this.redirector.onError = this.onRedirectorError.bind(this)
    this.module.onSend = this.redirector.send.bind(this.redirector)
    this.module.bpp = this.selected()

    this.moveCanvas = canvas?.nativeElement ?? null
    this.moveCanvas?.addEventListener('mousemove', this.forwardMouseMove)
  }

  private onConnectionStateChange = (redirector: any, state: number): void => {
    this.deviceStatus.emit(state)
  }

  onRedirectorError(): void {
    this.reset()
  }

  init(): void {
    this.instantiate()
    this.autoConnect()
  }

  autoConnect(): void {
    if (this.redirector) {
      this.redirector.start(WebSocket)
      this.keyboardHelper?.GrabKeyInput()
    }
  }

  private onEncodingChange(): void {
    this.stopKvm()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.deviceConnection()) this.init()
    }, this.RECONNECT_DELAY_MS)
  }

  reset(): void {
    this.worker?.stop()
    this.moveCanvas?.removeEventListener('mousemove', this.forwardMouseMove)
    this.moveCanvas = null
    this.mouseHelper?.UnGrabMouseInput()
    this.mouseHelper = null
    this.redirector = null
    this.module = null
    this.dataProcessor = null
    this.height.set(400)
    this.width.set(400)
    if (this.context != null) this.context.canvas.width = this.context.canvas.height = 400
  }

  stopKvm(): void {
    if (this.reconnectTimer != null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.isEncodingChange = false
    this.redirector?.stop()
    this.keyboardHelper?.UnGrabKeyInput()
    this.reset()
  }

  onWheel(event: WheelEvent): void {
    this.mouseHelper?.wheel?.(event)
  }

  onMouseup(event: MouseEvent): void {
    this.mouseHelper?.mouseup(event)
  }

  onMousedown(event: MouseEvent): void {
    this.mouseHelper?.mousedown(event)
  }

  onMousemove(event: MouseEvent): void {
    this.mouseHelper?.mousemove(event)
  }

  sendHotkey(hotKeyType: string): void {
    if (!this.keyboardHelper) {
      console.warn('KVMComponent: Cannot send hotkey - keyboard helper not available')
      return
    }

    const keySequence = this.getKeySequence(hotKeyType)
    if (keySequence?.keys) {
      console.log('KVMComponent: Sending hotkey sequence for', hotKeyType)
      // Send each key in the sequence with a small delay
      keySequence.keys.forEach((key: KeyObject, index: number) => {
        setTimeout(() => {
          // Use the KeyboardHelper's existing handleKeyEvent method
          // 0 = Up, 1 = Down (from the UpDown enum)
          const upDown = key.down ? 1 : 0

          // Create a mock keyboard event with the key code
          const mockEvent = {
            keyCode: key.code,
            preventDefault: () => {},
            stopPropagation: () => {}
          } as KeyboardEvent

          // Use the existing handleKeyEvent method
          this.keyboardHelper!.handleKeyEvent(upDown, mockEvent)
        }, index * this.KEY_SEQUENCE_DELAY_MS) // delay between keys
      })
    }
  }

  private getKeySequence(hotKeyType: string): { keys: KeyObject[] } | null {
    // Check for function key patterns (alt-f1 to alt-f12, ctrl-alt-f1 to ctrl-alt-f12)
    const altFnMatch = hotKeyType.match(/^alt-f(\d+)$/)
    const ctrlAltFnMatch = hotKeyType.match(/^ctrl-alt-f(\d+)$/)

    if (altFnMatch) {
      const fnNum = parseInt(altFnMatch[1], 10)
      return this.buildFunctionKeySequence(fnNum, false)
    }

    if (ctrlAltFnMatch) {
      const fnNum = parseInt(ctrlAltFnMatch[1], 10)
      return this.buildFunctionKeySequence(fnNum, true)
    }

    // Handle other hotkey combinations
    switch (hotKeyType) {
      case 'ctrl-alt-del':
        return {
          keys: [
            { code: 17, down: true }, // Ctrl down (JS keyCode)
            { code: 18, down: true }, // Alt down (JS keyCode)
            { code: 46, down: true }, // Delete down (JS keyCode)
            { code: 46, down: false }, // Delete up (JS keyCode)
            { code: 18, down: false }, // Alt up (JS keyCode)
            { code: 17, down: false } // Ctrl up (JS keyCode)
          ]
        }
      case 'alt-tab':
        return {
          keys: [
            { code: 18, down: true }, // Alt down (JS keyCode)
            { code: 9, down: true }, // Tab down (JS keyCode)
            { code: 9, down: false }, // Tab up (JS keyCode)
            { code: 18, down: false } // Alt up (JS keyCode)
          ]
        }
      case 'alt-release':
        return {
          keys: [
            { code: 18, down: false } // Alt up (JS keyCode)
          ]
        }
      case 'windows':
        return {
          keys: [
            { code: 0xffe7, down: true }, // Windows key down
            { code: 0xffe7, down: false } // Windows key up
          ]
        }
      case 'windows-l':
        return {
          keys: [
            { code: 0xffe7, down: true }, // Windows down
            { code: 108, down: true }, // L down
            { code: 108, down: false }, // L up
            { code: 0xffe7, down: false } // Windows up
          ]
        }
      case 'windows-r':
        return {
          keys: [
            { code: 0xffe7, down: true }, // Windows down
            { code: 82, down: true }, // R down
            { code: 82, down: false }, // R up
            { code: 0xffe7, down: false } // Windows up
          ]
        }
      case 'windows-up':
        return {
          keys: [
            { code: 0xffe7, down: true }, // Windows down
            { code: 0xff52, down: true }, // Up arrow down
            { code: 0xff52, down: false }, // Up arrow up
            { code: 0xffe7, down: false } // Windows up
          ]
        }
      case 'windows-down':
        return {
          keys: [
            { code: 0xffe7, down: true }, // Windows down
            { code: 0xff54, down: true }, // Down arrow down
            { code: 0xff54, down: false }, // Down arrow up
            { code: 0xffe7, down: false } // Windows up
          ]
        }
      case 'windows-left':
        return {
          keys: [
            { code: 0xffe7, down: true }, // Windows down
            { code: 0xff51, down: true }, // Left arrow down
            { code: 0xff51, down: false }, // Left arrow up
            { code: 0xffe7, down: false } // Windows up
          ]
        }
      case 'windows-right':
        return {
          keys: [
            { code: 0xffe7, down: true }, // Windows down
            { code: 0xff53, down: true }, // Right arrow down
            { code: 0xff53, down: false }, // Right arrow up
            { code: 0xffe7, down: false } // Windows up
          ]
        }
      case 'ctrl-w':
        return {
          keys: [
            { code: 0xffe3, down: true }, // Ctrl down
            { code: 87, down: true }, // W down
            { code: 87, down: false }, // W up
            { code: 0xffe3, down: false } // Ctrl up
          ]
        }
      default:
        return null
    }
  }

  private buildFunctionKeySequence(fnNum: number, includeCtrl: boolean): { keys: KeyObject[] } | null {
    // Validate function key number (F1-F12)
    if (fnNum < 1 || fnNum > 12) {
      return null
    }

    // Calculate function key code: F1 = 0xffbe, F2 = 0xffbf, ..., F12 = 0xffc9
    const fnKeyCode = 0xffbe + (fnNum - 1)
    const keys: KeyObject[] = []

    // Add Ctrl if needed
    if (includeCtrl) {
      keys.push({ code: 0xffe3, down: true }) // Ctrl down
    }

    // Add Alt
    keys.push({ code: 0xffe9, down: true }) // Alt down

    // Add function key press
    keys.push({ code: fnKeyCode, down: true }) // Fn down
    keys.push({ code: fnKeyCode, down: false }) // Fn up

    // Release modifiers in reverse order
    keys.push({ code: 0xffe9, down: false }) // Alt up

    if (includeCtrl) {
      keys.push({ code: 0xffe3, down: false }) // Ctrl up
    }

    return { keys }
  }

  ngOnDestroy(): void {
    this.stopKvm()
    this.worker?.dispose()
  }
}
