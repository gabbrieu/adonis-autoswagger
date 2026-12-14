import vine from "@vinejs/vine";
export const blocked = vine.compile(vine.object({ private: vine.string() }));
throw new Error("PRIVATE");
