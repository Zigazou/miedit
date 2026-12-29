"use strict"
/**
 * @file teleinfo-vdu.js
 * The 80 column screen of the Minitel "mode mixte" (téléinformatique).
 *
 * A Minitel 1B and later can be switched by the server from Videotex (40
 * columns, this emulator's normal mode) to a 80x25 character mode decoding
 * ISO 6429 — the mode the STUM calls "mode mixte". This class is the screen
 * of that mode: an 80x25 grid of characters with ISO 6429 attributes, and the
 * operations an ISO 6429 decoder needs to drive it.
 *
 * The characters are drawn with the G0 font of the Videotex VDU, in the same
 * 8x10 cell, which makes a 640x250 canvas where Videotex uses 320x250. A real
 * Minitel shows both modes on the same area of its tube, so the page should
 * display this canvas at the size it gives to the Videotex one.
 *
 * Colors: mode mixte is monochrome. Bold is rendered as bright white over the
 * light gray of normal text.
 */

var Minitel = Minitel || {}

/**
 * @class TeleinfoVDU
 */
Minitel.TeleinfoVDU = class {
    /**
     * @param {HTMLCanvasElement} canvas The screen canvas.
     * @param {HTMLCanvasElement} cancur The cursor canvas, may be undefined.
     * @param {Minitel.FontSprite} font The G0 font of the Videotex VDU.
     * @param {Minitel.CharSize} char Character size in pixels.
     */
    constructor(canvas, cancur, font, char) {
        /** @member {number} */
        this.cols = Minitel.teleinfoColumns

        /** @member {number} */
        this.rows = Minitel.teleinfoRows

        this.canvas = canvas
        this.cancur = cancur
        this.font = font
        this.char = char

        this.context = undefined
        this.curContext = undefined

        /**
         * One entry per cell: the character code and its attributes.
         * @member {Object[][]}
         * @private
         */
        this.memory = []

        /**
         * Rows needing a repaint.
         * @member {boolean[]}
         * @private
         */
        this.changed = []

        /** Cursor position, 0 based. */
        this.x = 0
        this.y = 0

        /** Saved cursor position (ESC 7 / ESC 8). */
        this.saved = { x: 0, y: 0, attributes: null }

        /** @member {boolean} Is the cursor shown? */
        this.cursorVisible = false

        /**
         * ISO 6429 insert/replace mode (ESC[4h / ESC[4l). When true, a
         * character shifts the rest of the row to the right.
         * @member {boolean}
         */
        this.insertMode = false

        this.attributes = this.defaultAttributes()

        this.blinkOn = true
        this.timer = undefined

        this.clear()
    }

    /** The attributes a freshly reset SGR gives. */
    defaultAttributes() {
        return { bold: false, underline: false, blink: false, reverse: false }
    }

    /** An empty cell. */
    emptyCell() {
        return { code: 0x20, bold: false, underline: false, blink: false, reverse: false }
    }

    /** Start from a known state (called on every entry into 80 columns). */
    reset() {
        this.attributes = this.defaultAttributes()
        this.saved = { x: 0, y: 0, attributes: null }
        this.insertMode = false
        this.cursorVisible = false
        this.clear()
    }

    /**
     * Take over the canvases: size them for 80 columns and start drawing.
     */
    enable() {
        this.canvas.width = this.char.width * this.cols
        this.canvas.height = this.char.height * this.rows
        this.context = this.canvas.getContext("2d")
        this.context.imageSmoothingEnabled = false

        if(this.cancur) {
            this.cancur.width = this.canvas.width
            this.cancur.height = this.canvas.height
            this.curContext = this.cancur.getContext("2d")
            this.curContext.imageSmoothingEnabled = false
        }

        this.markAllChanged()
        this.render()

        if(this.timer === undefined) {
            // Blink and cursor blink.
            this.timer = window.setInterval(() => {
                this.blinkOn = !this.blinkOn
                this.memory.forEach((row, y) => {
                    if(row.some(cell => cell.blink)) this.changed[y] = true
                })
                this.render()
            }, 500)
        }
    }

    /**
     * Hand the canvases back to the Videotex VDU.
     */
    disable() {
        if(this.timer !== undefined) {
            window.clearInterval(this.timer)
            this.timer = undefined
        }
        if(this.curContext) {
            this.curContext.clearRect(0, 0, this.cancur.width, this.cancur.height)
        }
    }

    markAllChanged() {
        this.changed = []
        for(let y = 0; y < this.rows; y++) this.changed.push(true)
    }

    /**
     * Empty the screen and put the cursor home.
     */
    clear() {
        this.memory = []
        for(let y = 0; y < this.rows; y++) {
            const row = []
            for(let x = 0; x < this.cols; x++) row.push(this.emptyCell())
            this.memory.push(row)
        }
        this.markAllChanged()
        this.x = 0
        this.y = 0
    }

    /* ------------------------------------------------------------------ *
     * Writing                                                            *
     * ------------------------------------------------------------------ */

    /**
     * Print one character at the cursor and advance it.
     * @param {number} code Character code (ASCII).
     */
    print(code) {
        if(this.x >= this.cols) {
            // Wrap only when a character actually has to be printed, so that
            // writing in the last column does not scroll on its own.
            this.x = 0
            this.lineFeed()
        }

        if(this.insertMode) {
            const row = this.memory[this.y]
            row.splice(this.cols - 1, 1)
            row.splice(this.x, 0, this.emptyCell())
        }

        const cell = this.memory[this.y][this.x]
        cell.code = code
        cell.bold = this.attributes.bold
        cell.underline = this.attributes.underline
        cell.blink = this.attributes.blink
        cell.reverse = this.attributes.reverse

        this.changed[this.y] = true
        this.x++
    }

    /** Move to the first column. */
    carriageReturn() { this.x = 0 }

    /** Move one row down, scrolling the screen when at the bottom. */
    lineFeed() {
        this.y++
        if(this.y >= this.rows) {
            this.y = this.rows - 1
            this.scrollUp()
        }
    }

    /** Scroll the whole screen up by one row. */
    scrollUp() {
        this.memory.shift()
        const row = []
        for(let x = 0; x < this.cols; x++) row.push(this.emptyCell())
        this.memory.push(row)
        this.markAllChanged()
    }

    /* ------------------------------------------------------------------ *
     * ISO 6429 operations                                                *
     * ------------------------------------------------------------------ */

    /** CUP — set the cursor, 1 based as ISO 6429 counts. */
    locate(row, col) {
        this.y = Math.min(Math.max(row - 1, 0), this.rows - 1)
        this.x = Math.min(Math.max(col - 1, 0), this.cols - 1)
    }

    /** CUU, CUD, CUF, CUB. */
    moveUp(n)    { this.y = Math.max(this.y - n, 0) }
    moveDown(n)  { this.y = Math.min(this.y + n, this.rows - 1) }
    moveRight(n) { this.x = Math.min(this.x + n, this.cols - 1) }
    moveLeft(n)  { this.x = Math.max(this.x - n, 0) }

    /**
     * ED — erase in display.
     * @param {number} mode 0 cursor to end, 1 start to cursor, 2 everything.
     */
    eraseInDisplay(mode) {
        if(mode === 2) {
            this.clear()
            return
        }

        this.cancelWrap()
        const from = mode === 1 ? 0 : this.y
        const to = mode === 1 ? this.y : this.rows - 1
        for(let y = from; y <= to; y++) {
            for(let x = 0; x < this.cols; x++) {
                if(mode === 0 && y === this.y && x < this.x) continue
                if(mode === 1 && y === this.y && x > this.x) continue
                this.memory[y][x] = this.emptyCell()
            }
            this.changed[y] = true
        }
    }

    /**
     * EL — erase in line.
     * @param {number} mode 0 cursor to end, 1 start to cursor, 2 whole line.
     */
    eraseInLine(mode) {
        this.cancelWrap()
        const from = mode === 0 ? this.x : 0
        const to = mode === 1 ? this.x : this.cols - 1
        for(let x = from; x <= to; x++) this.memory[this.y][x] = this.emptyCell()
        this.changed[this.y] = true
    }

    /**
     * After a character is printed in the last column, the cursor waits just
     * outside the row for the next one. Row editing needs it back inside.
     * @private
     */
    cancelWrap() { this.x = Math.min(this.x, this.cols - 1) }

    /** IL — insert n blank lines at the cursor row. */
    insertLine(n) {
        n = Math.min(n, this.rows - this.y)
        for(let i = 0; i < n; i++) {
            this.memory.splice(this.rows - 1, 1)
            const row = []
            for(let x = 0; x < this.cols; x++) row.push(this.emptyCell())
            this.memory.splice(this.y, 0, row)
        }
        this.markAllChanged()
    }

    /** DL — delete n lines at the cursor row. */
    deleteLine(n) {
        n = Math.min(n, this.rows - this.y)
        for(let i = 0; i < n; i++) {
            this.memory.splice(this.y, 1)
            const row = []
            for(let x = 0; x < this.cols; x++) row.push(this.emptyCell())
            this.memory.push(row)
        }
        this.markAllChanged()
    }

    /** DCH — delete n characters at the cursor, pulling the row left. */
    deleteChar(n) {
        this.cancelWrap()
        n = Math.min(n, this.cols - this.x)
        const row = this.memory[this.y]
        for(let i = 0; i < n; i++) {
            row.splice(this.x, 1)
            row.push(this.emptyCell())
        }
        this.changed[this.y] = true
    }

    /** ICH — insert n blanks at the cursor, pushing the row right. */
    insertChar(n) {
        this.cancelWrap()
        n = Math.min(n, this.cols - this.x)
        const row = this.memory[this.y]
        for(let i = 0; i < n; i++) {
            row.splice(this.cols - 1, 1)
            row.splice(this.x, 0, this.emptyCell())
        }
        this.changed[this.y] = true
    }

    /**
     * SGR — select graphic rendition.
     * @param {number[]} params The parameters, empty meaning [0].
     */
    setAttributes(params) {
        if(params.length === 0) params = [0]

        params.forEach(p => {
            switch(p) {
                case 0:  this.attributes = this.defaultAttributes(); break
                case 1:  this.attributes.bold = true; break
                case 4:  this.attributes.underline = true; break
                case 5:  this.attributes.blink = true; break
                case 7:  this.attributes.reverse = true; break
                case 22: this.attributes.bold = false; break
                case 24: this.attributes.underline = false; break
                case 25: this.attributes.blink = false; break
                case 27: this.attributes.reverse = false; break
                default: break // colors are meaningless on a monochrome mode
            }
        })
    }

    /** DECSC / DECRC. */
    saveCursor() {
        this.saved = {
            x: this.x,
            y: this.y,
            attributes: Object.assign({}, this.attributes)
        }
    }

    restoreCursor() {
        this.x = this.saved.x
        this.y = this.saved.y
        if(this.saved.attributes) {
            this.attributes = Object.assign({}, this.saved.attributes)
        }
    }

    setCursorVisible(visible) {
        this.cursorVisible = visible
        this.drawCursor()
    }

    /* ------------------------------------------------------------------ *
     * Rendering                                                          *
     * ------------------------------------------------------------------ */

    /**
     * Repaint every row marked as changed, and the cursor.
     */
    render() {
        if(!this.context || !this.font || !this.font.isReady) return

        const cw = this.char.width
        const ch = this.char.height

        // The font is shared with the Videotex VDU, which may be in color.
        const color = this.font.color
        this.font.color = false

        for(let y = 0; y < this.rows; y++) {
            if(!this.changed[y]) continue
            this.changed[y] = false

            for(let x = 0; x < this.cols; x++) {
                const cell = this.memory[y][x]
                const px = x * cw
                const py = y * ch

                // A blinking cell spends half its time looking like its
                // background.
                const hidden = cell.blink && !this.blinkOn

                // Normal text is light gray, bold is bright white.
                const ink = cell.bold ? 7 : 5
                const front = cell.reverse ? 0 : ink
                const back = cell.reverse ? ink : 0

                this.context.fillStyle = Minitel.grays[back]
                this.context.fillRect(px, py, cw, ch)

                if(!hidden && cell.code !== 0x20) {
                    this.font.writeChar(
                        this.context, cell.code, px, py,
                        { x: 0, y: 0 }, { width: 1, height: 1 },
                        front, false
                    )
                }

                if(cell.underline && !hidden) {
                    this.context.fillStyle = Minitel.grays[front]
                    this.context.fillRect(px, py + ch - 1, cw, 1)
                }
            }
        }

        this.font.color = color
        this.drawCursor()
    }

    /**
     * Draw the block cursor on the cursor canvas.
     * @private
     */
    drawCursor() {
        if(!this.curContext) return

        this.curContext.clearRect(0, 0, this.cancur.width, this.cancur.height)
        if(!this.cursorVisible || !this.blinkOn) return

        this.curContext.fillStyle = Minitel.grays[7]
        this.curContext.fillRect(
            Math.min(this.x, this.cols - 1) * this.char.width,
            this.y * this.char.height,
            this.char.width,
            this.char.height
        )
    }

    /**
     * The text of the screen, one string per row.
     * @return {string[]}
     */
    getText() {
        return this.memory.map(
            row => row.map(cell => String.fromCharCode(cell.code)).join("")
        )
    }
}
