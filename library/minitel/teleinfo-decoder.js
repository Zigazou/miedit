"use strict"
/**
 * @file teleinfo-decoder.js
 * The ISO 6429 (ANSI) decoder of the Minitel "mode mixte" (téléinformatique).
 *
 * The STUM says of mode mixte only that it is "25 rows of 80 columns with
 * decoding respecting ISO 6429". This decoder implements the following subset:
 *
 *   CUP  ESC[row;colH   cursor position (also ESC[H)
 *   CUU  ESC[nA         cursor up          CUD  ESC[nB   cursor down
 *   CUF  ESC[nC         cursor forward     CUB  ESC[nD   cursor back
 *   ED   ESC[nJ         erase in display   EL   ESC[nK   erase in line
 *   IL   ESC[nL         insert lines       DL   ESC[nM   delete lines
 *   ICH  ESC[n@         insert characters  DCH  ESC[nP   delete characters
 *   SM   ESC[4h         insert mode on     RM   ESC[4l   insert mode off
 *   SGR  ESC[...m       0 reset, 1 bold, 4 underline, 5 blink, 7 reverse,
 *                       22 not bold, 24 not underlined, 25 not blinking,
 *                       27 not reversed
 *   DECSC ESC 7 / DECRC ESC 8   save and restore the cursor
 *
 * plus CR, LF, VT, FF, BS, HT, BEL, and the Videotex cursor on/off (0x11 /
 * 0x14).
 *
 * It also watches for the Videotex protocol sequences, because that is how a
 * server leaves the mode: PRO2 MIXTE2 (ESC : 2 ~) goes back to 40 columns.
 */

var Minitel = Minitel || {}

/**
 * @class TeleinfoDecoder
 */
Minitel.TeleinfoDecoder = class {
    /**
     * @param {Minitel.TeleinfoVDU} vdu The 80 column screen to drive.
     * @param {function} onExit Called when the stream asks for 40 columns.
     * @param {HTMLAudioElement} bip The beep sound, may be undefined.
     */
    constructor(vdu, onExit, bip) {
        this.vdu = vdu
        this.onExit = onExit
        this.bip = bip

        this.state = "ground"

        /** Collected CSI parameter bytes. @private */
        this.params = ""

        /** Bytes still expected by a Videotex protocol sequence. @private */
        this.proBytes = []
        this.proWanted = 0
    }

    /** Start from a known state (called on every entry into 80 columns). */
    reset() {
        this.state = "ground"
        this.params = ""
        this.proBytes = []
        this.proWanted = 0
    }

    /**
     * Decode one byte.
     * @param {number} c The byte.
     */
    decode(c) {
        switch(this.state) {
            case "ground":   this.ground(c); break
            case "escape":   this.escape(c); break
            case "csi":      this.csi(c); break
            case "protocol": this.protocol(c); break
        }
    }

    /**
     * Decode a list of bytes. Stops early if the stream leaves 80 columns, and
     * returns whatever is left so the caller can hand it to the Videotex
     * decoder.
     * @param {number[]} items
     * @return {number[]} The bytes not consumed.
     */
    decodeList(items) {
        for(let i = 0; i < items.length; i++) {
            this.decode(items[i])
            if(this.exited) {
                this.exited = false
                return items.slice(i + 1)
            }
        }
        return []
    }

    /* ------------------------------------------------------------------ *
     * States                                                             *
     * ------------------------------------------------------------------ */

    /** @private */
    ground(c) {
        if(c === 0x1B) { this.state = "escape"; return }

        switch(c) {
            case 0x07: if(this.bip) { this.bip.currentTime = 0; this.bip.play() } return
            case 0x08: this.vdu.moveLeft(1); return
            case 0x09: {
                // Tab stops every 8 columns, as ISO 6429 has them by default.
                const next = Math.min((Math.floor(this.vdu.x / 8) + 1) * 8,
                                      this.vdu.cols - 1)
                this.vdu.x = next
                return
            }
            case 0x0A: this.vdu.lineFeed(); return
            case 0x0B: this.vdu.moveUp(1); return
            case 0x0C: this.vdu.clear(); return
            case 0x0D: this.vdu.carriageReturn(); return
            case 0x11: this.vdu.setCursorVisible(true); return   // Videotex CON
            case 0x14: this.vdu.setCursorVisible(false); return  // Videotex COF
        }

        // Everything printable goes to the screen.
        if(c >= 0x20 && c !== 0x7F) this.vdu.print(c)
    }

    /** @private */
    escape(c) {
        switch(c) {
            case 0x5B: // '[' — CSI
                this.params = ""
                this.state = "csi"
                return

            case 0x37: // '7' — DECSC
                this.vdu.saveCursor()
                this.state = "ground"
                return

            case 0x38: // '8' — DECRC
                this.vdu.restoreCursor()
                this.state = "ground"
                return

            // The Videotex protocol sequences: PRO1 takes one more byte, PRO2
            // two, PRO3 three. They are swallowed whole; only MIXTE2 matters.
            case 0x39: this.proWanted = 1; this.proBytes = []; this.state = "protocol"; return
            case 0x3A: this.proWanted = 2; this.proBytes = []; this.state = "protocol"; return
            case 0x3B: this.proWanted = 3; this.proBytes = []; this.state = "protocol"; return

            default:
                // Anything else (a stray Videotex attribute for example) is
                // ignored rather than printed.
                this.state = "ground"
                return
        }
    }

    /** @private */
    csi(c) {
        // Parameter and intermediate bytes
        if(c >= 0x30 && c <= 0x3F) { this.params += String.fromCharCode(c); return }
        if(c >= 0x20 && c <= 0x2F) { return }

        // Final byte
        if(c >= 0x40 && c <= 0x7E) {
            this.execute(String.fromCharCode(c))
            this.state = "ground"
            return
        }

        this.state = "ground"
    }

    /** @private */
    protocol(c) {
        this.proBytes.push(c)
        if(this.proBytes.length < this.proWanted) return

        this.state = "ground"

        // PRO2 MIXTE2 = ESC : 2 ~ — back to Videotex, 40 columns.
        if(this.proWanted === 2 &&
           this.proBytes[0] === 0x32 &&
           this.proBytes[1] === 0x7E) {
            this.exited = true
            if(this.onExit) this.onExit()
        }
    }

    /* ------------------------------------------------------------------ *
     * Command execution                                                  *
     * ------------------------------------------------------------------ */

    /**
     * Split the collected parameters, mapping empty ones to a default.
     * @private
     */
    numbers(fallback) {
        if(this.params === "") return []
        return this.params.split(";").map(p => (p === "" ? fallback : parseInt(p, 10)))
    }

    /**
     * Run a CSI sequence.
     * @param {string} final The final byte as a character.
     * @private
     */
    execute(final) {
        // Private sequences (ESC[?…) are not supported.
        if(this.params.startsWith("?")) return

        const args = this.numbers(0)
        const first = args.length > 0 && !isNaN(args[0]) ? args[0] : 0
        const count = first === 0 ? 1 : first

        switch(final) {
            case "H":
            case "f":
                this.vdu.locate(args.length > 0 ? (args[0] || 1) : 1,
                                args.length > 1 ? (args[1] || 1) : 1)
                break

            case "A": this.vdu.moveUp(count); break
            case "B": this.vdu.moveDown(count); break
            case "C": this.vdu.moveRight(count); break
            case "D": this.vdu.moveLeft(count); break

            case "J": this.vdu.eraseInDisplay(first); break
            case "K": this.vdu.eraseInLine(first); break

            case "L": this.vdu.insertLine(count); break
            case "M": this.vdu.deleteLine(count); break
            case "P": this.vdu.deleteChar(count); break
            case "@": this.vdu.insertChar(count); break

            case "m": this.vdu.setAttributes(this.numbers(0)); break

            case "h": if(args.indexOf(4) >= 0) this.vdu.insertMode = true; break
            case "l": if(args.indexOf(4) >= 0) this.vdu.insertMode = false; break

            default: break
        }
    }
}
