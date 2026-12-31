import { MessageExchange, type PassElement, type ProcessModel } from "../elements.js";
import { Alps, StandardPass } from "../generated/vocab.js";
import { Names } from "./names.js";

export enum ExchangeType { STANDARD, ABSTRACT, FINALIZED }

/** A message exchange. Sender, receiver and message may be missing if the model leaves them out. */
export class Exchange {
  constructor(readonly element: PassElement, readonly type: ExchangeType, readonly sender: PassElement | undefined,
              readonly receiver: PassElement | undefined, readonly message: PassElement | undefined) {}

  static of(model: ProcessModel): Exchange[] {
    const result: Exchange[] = [];
    for (const e of model.elements()) {
      let type = Exchange.legacyType(e);
      if (type === undefined) {
        if (!(e instanceof MessageExchange)) continue;
        type = e.hasType(Alps.FinalizedMessageExchange) ? ExchangeType.FINALIZED
          : e.hasType(Alps.AbstractMessageExchange) ? ExchangeType.ABSTRACT : ExchangeType.STANDARD;
      }
      result.push(new Exchange(e, type, e.related(StandardPass.hasSender)[0], e.related(StandardPass.hasReceiver)[0],
        e.related(StandardPass.hasMessageType)[0]));
    }
    return result;
  }

  /** The type of an exchange as older Visio exports wrote it, with names the ontology does not have. */
  static legacyType(e: PassElement): ExchangeType | undefined {
    for (const t of e.typeIris) {
      if (t === StandardPass.NS + "AbstractMessageExchange" || t === StandardPass.NS + "AbstractMessageConnector"
        || t === Alps.NS + "AbstractMessageConnector") return ExchangeType.ABSTRACT;
      if (t === StandardPass.NS + "FinalizedMessageExchange" || t === StandardPass.NS + "FinalizedMessageConnector"
        || t === Alps.NS + "FinalizedMessageConnector") return ExchangeType.FINALIZED;
    }
    return undefined;
  }

  isComplete(): this is CompleteExchange {
    return this.sender !== undefined && this.receiver !== undefined;
  }

  connects(oneIri: string, otherIri: string): boolean {
    const from = this.sender?.iri;
    const to = this.receiver?.iri;
    return from === oneIri && to === otherIri || from === otherIri && to === oneIri;
  }

  get messageName(): string {
    return this.message === undefined ? "a message" : Names.quoted(this.message);
  }
}

/** An exchange with a sender and a receiver. */
export type CompleteExchange = Exchange & { readonly sender: PassElement; readonly receiver: PassElement };
