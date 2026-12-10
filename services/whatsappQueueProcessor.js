import { randomUUID } from "node:crypto";
import { claimWhatsAppEvents, enqueueWhatsAppReply, finishWhatsAppEvent } from "./whatsappWebhookService.js";

function parseStructuredOrder(body) {
  const source=String(body||"").trim();
  if(!/^PEDIDO:/i.test(source))return null;
  let parsed;
  try{parsed=JSON.parse(source.slice("PEDIDO:".length).trim());}
  catch{return {invalid:true};}
  if(!parsed||typeof parsed!=="object"||Array.isArray(parsed)||
     Object.keys(parsed).some(key=>key!=="items"&&key!=="customerNote")||
     !Array.isArray(parsed.items)||parsed.items.length<1)return {invalid:true};
  return parsed;
}

export async function processWhatsAppQueue({
  pool,workerId="wa-processor-"+randomUUID(),limit=20,aiReply,createOrder,
  getHistory=()=>[],saveHistory=()=>{},phoneNumberId
}) {
  const events=await claimWhatsAppEvents(pool,workerId,limit),processed=[];
  for(const event of events){
    const data=event.payload||{};
    try{
      if(data.message_type!=="text"||!data.body){
        await enqueueWhatsAppReply(pool,{
          eventId:event.event_id,conversationId:data.conversation_id,phoneNumberId:data.phone_number_id,
          recipientE164:data.phone_e164,
          body:"Por ahora solo puedo atender mensajes de texto. Puedes escribirnos de nuevo con tu consulta."
        });
      }else{
        const orderInput=parseStructuredOrder(data.body);
        if(orderInput?.invalid){
          await enqueueWhatsAppReply(pool,{
            eventId:event.event_id,conversationId:data.conversation_id,phoneNumberId:data.phone_number_id,
            recipientE164:data.phone_e164,
            body:'Formato de pedido no válido. Usa PEDIDO: {"items":[{"productId":"ID_DEL_CATALOGO","weightGramsPerUnit":250,"quantity":1}]}'
          });
        }else if(orderInput){
          if(typeof createOrder!=="function")throw new Error("El servicio de pedidos no está disponible");
          await createOrder({
            input:orderInput,
            context:{customerId:data.customer_id,phoneE164:data.phone_e164,channel:"whatsapp",verified:true,verifiedBy:"cloud_api_signed_webhook"},
            requestKey:"whatsapp:"+data.message_id,
            originatingMessageId:data.message_id,
            conversationId:data.conversation_id
          });
        }else{
          if(typeof aiReply!=="function")throw new Error("El asistente de WhatsApp no está disponible");
          const key="wa:"+data.phone_e164.replace(/^\+/,"");
          const history=await getHistory({key,conversationId:data.conversation_id,customerId:data.customer_id,messageId:data.message_id});
          const message=String(data.body).trim().slice(0,2000);
          const answer=await aiReply(history,message,"whatsapp");
          const reply=typeof answer==="string"?answer:answer?.reply;
          if(typeof reply!=="string"||!reply.trim())throw new Error("El asistente no devolvió una respuesta de texto");
          saveHistory(key,message,reply);
          await enqueueWhatsAppReply(pool,{
            eventId:event.event_id,conversationId:data.conversation_id,
            phoneNumberId:data.phone_number_id||phoneNumberId,
            recipientE164:data.phone_e164,body:reply
          });
        }
      }
      await finishWhatsAppEvent(pool,{eventId:event.event_id,workerId,outcome:"processed"});
      processed.push({eventId:event.event_id,status:"processed"});
    }catch(error){
      const outcome=Number(event.attempts)>=8?"dead":"retry";
      await finishWhatsAppEvent(pool,{
        eventId:event.event_id,workerId,outcome,error:error.message||"Error procesando mensaje",
        delaySeconds:Math.min(3600,15*(2**Math.min(Number(event.attempts)||1,8)))
      });
      processed.push({eventId:event.event_id,status:outcome,error:error.message});
    }
  }
  return {claimed:events.length,processed};
}
