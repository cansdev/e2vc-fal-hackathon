// Endpoint IDs and I/O types, checked against the live fal schemas via the fal MCP on 28 Nov 2026.
// Input types list the fields we use (not every field the model accepts). Output types come from the
// schema's output_fields; "measured" marks the ones confirmed against a real response.
export const EP = {
  subject: "fal-ai/sam-3/3d-objects",
  subjectHunyuan: "fal-ai/hunyuan-3d/v3.1/pro/image-to-3d", // fal's pick; candidate, see ARCHITECTURE section 11
  subjectMeshy: "meshy/v7.1/image-to-3d",                   // legacy alternative; $0.80 a model
  subjectRodin: "fal-ai/hyper3d/rodin/v2.5",                // product photo -> textured GLB (server/product.ts); $0.40 a model
  finishFallback: "minimax/h3-max/reference-to-video",      // plan B if 3d-to-video fails
  setPlate: "google/nano-banana-2.1/edit",
  setGeometry: "microsoft/moge-3",
  director: "openrouter/router",
  finish: "minimax/h3-max/3d-to-video",
  sound: "mirelo-ai/sfx2.0/video-to-video",
} as const;

export interface FalFile {
  url: string;
  content_type?: string;
  file_name?: string | null;       // null on MoGe's PNG outputs
  file_size?: number | null;
  width?: number;                  // images only
  height?: number;
}

// ---- Subject: fal-ai/sam-3/3d-objects ----
export interface SubjectInput {
  image_url: string;
  prompt?: string;                 // default "car": ALWAYS set it to the product noun
  box_prompts?: { x_min: number; y_min: number; x_max: number; y_max: number; object_id?: number }[]; // integer pixels
  point_prompts?: { x: number; y: number; label: 0 | 1; object_id?: number }[];                       // integer pixels
  mask_urls?: string[];
  pointmap_url?: string;           // NPY/NPZ, could feed MoGe depth here for better scale
  export_textured_glb?: boolean;   // default false (vertex colors)
  detection_threshold?: number;    // 0.1-1
  seed?: number;
}
export interface SubjectOutput {
  gaussian_splat: FalFile;         // .ply, always returned
  model_glb?: FalFile;             // mesh proxy for shadows/picking
  metadata: unknown[];             // per-object rotation/translation/scale
  individual_splats?: FalFile[] | null;
  individual_glbs?: (FalFile | null)[] | null;
  artifacts_zip?: FalFile | null;
}

// ---- Subject candidate: fal-ai/hunyuan-3d/v3.1/pro/image-to-3d ----
// Wants a clean photo: simple background, single object, object > 50% of frame. No segmentation, no splat.
export interface SubjectHunyuanInput {
  input_image_url: string;         // front view, 128-5000 px, <= 8 MB
  back_image_url?: string;
  left_image_url?: string;
  right_image_url?: string;
  top_image_url?: string;
  bottom_image_url?: string;
  left_front_image_url?: string;   // 45 degree views
  right_front_image_url?: string;
  generate_type?: "Normal" | "Geometry"; // default Normal (textured)
  enable_pbr?: boolean;            // default false
  face_count?: number;             // 40k-1.5M, default 500k
}
export interface SubjectHunyuanOutput {
  model_glb: FalFile;
  model_urls: Record<string, unknown>;
  thumbnail?: FalFile | null;
  seed?: number | null;
}

// ---- Product mesh: meshy/v7.1/image-to-3d (schema read 28 Nov 2026; not yet run) ----
// Meshy's latest standard model ($0.80 per generation, flat). Smart Topology (low-poly) lives at meshy/t2.5.
export interface SubjectMeshyInput {
  image_url: string;               // jpg / png, <= 20 MB
  topology?: "triangle" | "quad";  // default triangle
  target_polycount?: number;       // 100-300k, default 30k
  symmetry_mode?: "off" | "auto" | "on"; // default auto
  should_remesh?: boolean;         // default true
  should_texture?: boolean;        // default true
  enable_pbr?: boolean;            // default false
  geometry_resolution?: "standard" | "2k" | "4k" | null; // 4k only on 7.1; unset = Meshy's default
  texture_prompt?: string | null;  // <= 800 chars
  texture_image_url?: string | null;
  pose_mode?: "a-pose" | "t-pose" | "";
  enable_safety_checker?: boolean;
}
export interface SubjectMeshyOutput {
  model_glb: FalFile;
  model_urls: Record<string, unknown>;
  texture_urls?: unknown[];
  thumbnail?: FalFile | null;
  seed?: number | null;
}

// ---- Product mesh: fal-ai/hyper3d/rodin/v2.5 (Hyper3D - Rodin V2.5 - Image to 3D; schema read 28 Nov 2026) ----
// $0.40 per generation (+$0.80 if addons.high_pack is true).
export type RodinTier =
  | "Gen-2.5-Minimum"
  | "Gen-2.5-Extreme-Low"
  | "Gen-2.5-Low"
  | "Gen-2.5-Medium"
  | "Gen-2.5-High"
  | "Gen-2.5-Extreme-High";

export type RodinQualityMeshOption =
  | "Auto"
  | "4K Quad"
  | "8K Quad"
  | "18K Quad"
  | "50K Quad"
  | "100K Quad"
  | "200K Quad"
  | "2K Triangle"
  | "20K Triangle"
  | "50K Triangle"
  | "150K Triangle"
  | "500K Triangle"
  | "1M Triangle"
  | "2M Triangle";

export type RodinMaterial = "PBR" | "Shaded" | "All" | "None";

export interface SubjectRodinInput {
  image_urls: string[];            // 1-5 images, required for Image-to-3D mode
  prompt?: string;                 // <= 1024 chars; optional (auto-generated from images if empty)
  tier?: RodinTier;                // default "Gen-2.5-High"
  use_original_alpha?: boolean;    // default false
  seed?: number | null;            // 0-65535
  geometry_file_format?: "glb" | "usdz" | "fbx" | "obj" | "stl"; // default "glb"
  material?: RodinMaterial;        // default "All"
  quality_mesh_option?: RodinQualityMeshOption; // default "Auto"
  texture_mode?: "legacy" | "extreme-low" | "low" | "medium" | "high" | null;
  enable_creative_mode?: boolean;  // default false
  hd_texture?: boolean;            // default false
  texture_delight?: boolean;       // default false
  is_micro?: boolean;              // default false (only effective with Gen-2.5-Extreme-High)
  TAPose?: boolean;                // default false
  bbox_condition?: { width: number; height: number; length: number } | null;
  addons?: { high_pack?: boolean } | null;
  preview_render?: boolean;        // default false
  enable_safety_checker?: boolean; // default true
}
export interface SubjectRodinOutput {
  model_mesh: FalFile;             // generated .glb 3D object file
  model_meshes?: FalFile[];        // additional 3D object files besides model_mesh
  seed: number;
  textures: FalFile[];
}

// ---- Set plate: google/nano-banana-2.1/edit ----
export interface SetPlateInput {
  prompt: string;
  image_urls?: string[];
  aspect_ratio?: "auto" | "21:9" | "16:9" | "3:2" | "4:3" | "1:1";
  resolution?: "1K" | "2K" | "4K";  // default 1K
  output_format?: "jpeg" | "png" | "webp"; // default png
  num_images?: number;             // default 1
  seed?: number;
}
export interface SetPlateOutput { images: FalFile[]; description: string }

// ---- Set geometry: microsoft/moge-3 ----
export interface SetGeometryInput {
  image_url: string;
  fov_x?: number;                  // known horizontal FoV in degrees; otherwise estimated
  resolution_level?: number;       // 0-9, default 9
  num_refinement_steps?: number;   // 0-5, default 3
  edge_threshold?: number;         // default 0.04; lower cuts more edges at depth jumps
  export_glb?: boolean;            // default true
  export_ply?: boolean;            // default true
  apply_mask?: boolean;            // default true (drops sky / uncertain)
}
export interface SetGeometryOutput { // measured (request 01a220e5)
  model_mesh?: FalFile | null;     // textured GLB
  point_cloud?: FalFile | null;    // coloured PLY points, NOT gaussian splats
  mask: FalFile;
  depth_map: FalFile;
  normal_map: FalFile;
  fov_x: number;                   // degrees
  fov_y: number;
  intrinsics: number[][];          // normalised 3x3 [[fx,0,cx],[0,fy,cy],[0,0,1]]
}

// ---- Director: openrouter/router ----
// The schema has NO json-mode / response_format field: JSON is enforced by prompt + validation only.
export interface DirectorInput {
  model: string;                   // e.g. "google/gemini-3.8-flash" for speed
  prompt: string;
  system_prompt?: string;
  temperature?: number;            // 0-2, default 1
  max_tokens?: number;
  reasoning?: boolean;             // default false
}
export interface DirectorOutput { output: string; usage?: unknown; reasoning?: string | null; error?: string | null }

// ---- Finish: minimax/h3-max/3d-to-video ----
export interface FinishInput {
  video_url: string;               // raw render, <=15 s, <=32 shots
  reference_image_urls?: string[]; // <=8: product photo + set plate. Same refs for every shot = consistency
  prompt?: string;                 // <=2000 chars, describe what the proxies are
  resolution?: "480P" | "768P" | "1080P"; // default 768P
  max_generated_reference_images?: number; // ignored when refs supplied
}
export interface FinishOutput { video: FalFile }

// ---- Finish plan B: minimax/h3-max/reference-to-video ----
// Unlike 3d-to-video, duration is NOT taken from the video (default 5 s) and prompt is required.
export interface FinishFallbackInput {
  prompt: string;                  // refer to refs as "Video 1", "Image 1", "Image 2"
  duration: number;                // 0.92-15; set to the raw render's length
  reference_video_urls: string[];  // the raw render; 2-15 s each, <= 3 clips, <= 15 s combined
  reference_image_urls?: string[]; // product photo + set plate; images+videos+audio <= 12 files
  prompt_expansion_mode?: "disabled" | "balanced" | "quality"; // required by the schema, default balanced
  resolution?: "480P" | "768P" | "1080P"; // default 768P
  aspect_ratio?: "adaptive" | "21:9" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16";
  seed?: number;
}
export interface FinishFallbackOutput { video: FalFile; seed: number; expanded_prompt?: string | null }

// ---- Sound: mirelo-ai/sfx2.0/video-to-video ----
export interface SoundInput {
  video_url: string;
  text_prompt?: string;            // <=2000 chars
  negative_prompt?: string;        // <=1000 chars
  duration: number;                // REQUIRED here: the endpoint defaults to 10 s, so a 15 s clip would get 10 s of sound
  num_samples?: number;            // default 2, billed per sample; use 1
  preserve_speech?: boolean;       // default TRUE; we want false
  seed?: number;
}
export interface SoundOutput { video: FalFile[]; model: string }
