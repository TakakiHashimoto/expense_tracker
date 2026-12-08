export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      accounts: {
        Row: {
          available_balance: number | null
          balance_as_of: string | null
          created_at: string
          currency: string
          current_balance: number | null
          id: string
          is_active: boolean
          mask: string | null
          name: string
          official_name: string | null
          plaid_account_id: string | null
          plaid_item_id: string | null
          subtype: string | null
          type: string
          user_id: string
        }
        Insert: {
          available_balance?: number | null
          balance_as_of?: string | null
          created_at?: string
          currency?: string
          current_balance?: number | null
          id?: string
          is_active?: boolean
          mask?: string | null
          name: string
          official_name?: string | null
          plaid_account_id?: string | null
          plaid_item_id?: string | null
          subtype?: string | null
          type: string
          user_id: string
        }
        Update: {
          available_balance?: number | null
          balance_as_of?: string | null
          created_at?: string
          currency?: string
          current_balance?: number | null
          id?: string
          is_active?: boolean
          mask?: string | null
          name?: string
          official_name?: string | null
          plaid_account_id?: string | null
          plaid_item_id?: string | null
          subtype?: string | null
          type?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "accounts_plaid_item_id_fkey"
            columns: ["plaid_item_id"]
            isOneToOne: false
            referencedRelation: "plaid_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "accounts_user_id_plaid_item_id_fkey"
            columns: ["user_id", "plaid_item_id"]
            isOneToOne: false
            referencedRelation: "plaid_items"
            referencedColumns: ["user_id", "id"]
          },
        ]
      }
      budgets: {
        Row: {
          amount: number
          category_id: string
          created_at: string
          currency: string
          id: string
          month: string
          updated_at: string
          user_id: string
        }
        Insert: {
          amount: number
          category_id: string
          created_at?: string
          currency?: string
          id?: string
          month: string
          updated_at?: string
          user_id: string
        }
        Update: {
          amount?: number
          category_id?: string
          created_at?: string
          currency?: string
          id?: string
          month?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "budgets_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
        ]
      }
      categories: {
        Row: {
          created_at: string
          id: string
          is_active: boolean
          kind: string
          name: string
          raw_category: Json | null
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          is_active?: boolean
          kind: string
          name: string
          raw_category?: Json | null
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          is_active?: boolean
          kind?: string
          name?: string
          raw_category?: Json | null
          user_id?: string
        }
        Relationships: []
      }
      plaid_item_secrets: {
        Row: {
          access_token: string
          created_at: string
          plaid_item_id: string
        }
        Insert: {
          access_token: string
          created_at?: string
          plaid_item_id: string
        }
        Update: {
          access_token?: string
          created_at?: string
          plaid_item_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "plaid_item_secrets_plaid_item_id_fkey"
            columns: ["plaid_item_id"]
            isOneToOne: true
            referencedRelation: "plaid_items"
            referencedColumns: ["id"]
          },
        ]
      }
      plaid_items: {
        Row: {
          created_at: string
          id: string
          institution_id: string | null
          institution_name: string | null
          last_sync_at: string | null
          last_sync_error: string | null
          last_sync_status: string | null
          plaid_item_id: string
          status: string
          sync_lock_expires_at: string | null
          sync_lock_token: string | null
          transactions_cursor: string | null
          updated_at: string | null
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          institution_id?: string | null
          institution_name?: string | null
          last_sync_at?: string | null
          last_sync_error?: string | null
          last_sync_status?: string | null
          plaid_item_id: string
          status?: string
          sync_lock_expires_at?: string | null
          sync_lock_token?: string | null
          transactions_cursor?: string | null
          updated_at?: string | null
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          institution_id?: string | null
          institution_name?: string | null
          last_sync_at?: string | null
          last_sync_error?: string | null
          last_sync_status?: string | null
          plaid_item_id?: string
          status?: string
          sync_lock_expires_at?: string | null
          sync_lock_token?: string | null
          transactions_cursor?: string | null
          updated_at?: string | null
          user_id?: string
        }
        Relationships: []
      }
      transactions: {
        Row: {
          account_id: string
          amount: number
          authorized_date: string | null
          authorized_datetime: string | null
          auto_transaction_kind: string
          category_id: string | null
          category_source: string
          created_at: string
          currency: string | null
          currency_source: string
          id: string
          is_removed: boolean
          location: Json | null
          merchant: string | null
          name: string | null
          note: string | null
          payment_channel: string | null
          pending: boolean
          plaid_account_id: string | null
          plaid_item_id: string | null
          plaid_pending_reconciled_at: string | null
          plaid_pending_transaction_id: string | null
          plaid_transaction_id: string | null
          posted_date: string
          posted_datetime: string | null
          raw_category: Json | null
          transaction_kind: string | null
          transaction_kind_conflict: boolean | null
          preserve_posted_kind: boolean
          transaction_kind_override: string | null
          user_id: string
        }
        Insert: {
          account_id: string
          amount: number
          authorized_date?: string | null
          authorized_datetime?: string | null
          auto_transaction_kind?: string
          category_id?: string | null
          category_source?: string
          created_at?: string
          currency?: string | null
          currency_source?: string
          id?: string
          is_removed?: boolean
          location?: Json | null
          merchant?: string | null
          name?: string | null
          note?: string | null
          payment_channel?: string | null
          pending?: boolean
          plaid_account_id?: string | null
          plaid_item_id?: string | null
          plaid_pending_reconciled_at?: string | null
          plaid_pending_transaction_id?: string | null
          plaid_transaction_id?: string | null
          posted_date: string
          posted_datetime?: string | null
          raw_category?: Json | null
          transaction_kind?: string | null
          transaction_kind_conflict?: boolean | null
          preserve_posted_kind?: boolean
          transaction_kind_override?: string | null
          user_id: string
        }
        Update: {
          account_id?: string
          amount?: number
          authorized_date?: string | null
          authorized_datetime?: string | null
          auto_transaction_kind?: string
          category_id?: string | null
          category_source?: string
          created_at?: string
          currency?: string | null
          currency_source?: string
          id?: string
          is_removed?: boolean
          location?: Json | null
          merchant?: string | null
          name?: string | null
          note?: string | null
          payment_channel?: string | null
          pending?: boolean
          plaid_account_id?: string | null
          plaid_item_id?: string | null
          plaid_pending_reconciled_at?: string | null
          plaid_pending_transaction_id?: string | null
          plaid_transaction_id?: string | null
          posted_date?: string
          posted_datetime?: string | null
          raw_category?: Json | null
          transaction_kind?: string | null
          transaction_kind_conflict?: boolean | null
          preserve_posted_kind?: boolean
          transaction_kind_override?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "transactions_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transactions_account_id_plaid_item_id_fkey"
            columns: ["account_id", "plaid_item_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["id", "plaid_item_id"]
          },
          {
            foreignKeyName: "transactions_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transactions_plaid_item_id_fkey"
            columns: ["plaid_item_id"]
            isOneToOne: false
            referencedRelation: "plaid_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transactions_user_id_account_id_fkey"
            columns: ["user_id", "account_id"]
            isOneToOne: false
            referencedRelation: "accounts"
            referencedColumns: ["user_id", "id"]
          },
          {
            foreignKeyName: "transactions_user_id_plaid_item_id_fkey"
            columns: ["user_id", "plaid_item_id"]
            isOneToOne: false
            referencedRelation: "plaid_items"
            referencedColumns: ["user_id", "id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      classify_plaid_transaction: {
        Args: { p_amount: number; p_raw_category: Json }
        Returns: string
      }
      commit_plaid_accounts: {
        Args: {
          p_accounts: Json
          p_expected_cursor: string
          p_item_id: string
          p_lease_token: string
          p_snapshot_time: string
          p_user_id: string
        }
        Returns: boolean
      }
      commit_plaid_sync: {
        Args: {
          p_added: Json
          p_expected_cursor: string
          p_item_id: string
          p_lease_token: string
          p_modified: Json
          p_next_cursor: string
          p_removed: Json
          p_user_id: string
        }
        Returns: undefined
      }
      financial_category_totals: {
        Args: { p_currency: string; p_end: string; p_start: string }
        Returns: {
          bucket: string
          category_id: string
          category_name: string
          expense_count: number
          gross_expense: number
          net_spending: number
          pending_count: number
          refund_count: number
          refunds: number
        }[]
      }
      get_budget_report: {
        Args: { p_currency: string; p_month: string }
        Returns: Json
      }
      get_daily_expenses: { Args: { target_date: string }; Returns: number }
      get_financial_report: {
        Args: { p_currency: string; p_end: string; p_start: string }
        Returns: Json
      }
      get_monthly_expense_total: {
        Args: { end_date: string; start_date: string }
        Returns: number
      }
      get_monthly_transaction_summary: {
        Args: { end_date: string; start_date: string }
        Returns: {
          expense: number
          income: number
          net: number
        }[]
      }
      initialize_plaid_item: {
        Args: {
          p_access_token: string
          p_accounts: Json
          p_institution_id: string
          p_institution_name: string
          p_plaid_item_id: string
          p_snapshot_time: string
          p_user_id: string
        }
        Returns: Json
      }
      normalize_currency_code: { Args: { p_code: string }; Returns: string }
      record_plaid_sync_failure: {
        Args: {
          p_error_code: string
          p_expected_cursor: string
          p_item_id: string
          p_lease_token: string
          p_requires_update: boolean
          p_user_id: string
        }
        Returns: boolean
      }
      transaction_kind_matches_amount: {
        Args: { p_amount: number; p_kind: string }
        Returns: boolean
      }
      validate_reporting_scope: {
        Args: { p_currency: string; p_end: string; p_start: string }
        Returns: undefined
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const
