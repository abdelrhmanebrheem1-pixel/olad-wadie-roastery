export interface Product {
  id: number;
  name_ar: string;
  name_en?: string | null;
  description?: string | null;
  category_id?: number | null;
  price: number;
  final_price?: number;
  discount_price?: number | null;
  main_image_url?: string | null;
  units?: Array<{ key: string; label: string; price: number; final_price?: number; max_qty?: number | null; [key: string]: any }>;
  stock_qty?: number;
  is_active?: boolean;
  is_available?: boolean;
  [key: string]: any;
}
export interface Category {
  id: number;
  name_ar: string;
  name_en?: string | null;
  parent_id?: number | null;
  image_url?: string | null;
  product_count?: number;
  [key: string]: any;
}
export interface Store {
  settings?: Record<string, any>;
  categories?: Category[];
  delivery_areas?: Array<{ name: string; fee: number }>;
  payment_methods?: Array<{ key: string; label: string; enabled: boolean }>;
  [key: string]: any;
}
export interface Order {
  id: number;
  order_no: string;
  customer_name: string;
  phone: string;
  total: number;
  status: string;
  created_at: string;
  [key: string]: any;
}
